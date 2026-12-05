// Camada de rede: User-Agent de browser, timeout generoso, retry com backoff só para erros
// transitórios (5xx/429/rede) e um limite de concorrência para não martelar o site do Fênix.

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TIMEOUT_MS = 60_000;
const TENTATIVAS = 3;
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function erroDefinitivo(msg: string): Error & { definitivo: true } {
  return Object.assign(new Error(msg), { definitivo: true as const });
}

/** Valida ID vindo de API externa antes de interpolar em URL. */
export function assertSafeId(id: string, campo: string, maxLen = 64): string {
  if (typeof id !== 'string' || id.length < 1 || id.length > maxLen || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw erroDefinitivo(`${campo} inválido: ${JSON.stringify(String(id).slice(0, 64))}`);
  }
  return id;
}

/** Lê o corpo de uma resposta HTTP respeitando um teto rígido de bytes (Content-Length + stream). */
export async function readBoundedBytes(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<Uint8Array> {
  const cl = res.headers.get('content-length');
  if (cl !== null) {
    const anunciado = Number(cl);
    if (Number.isFinite(anunciado) && anunciado > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw erroDefinitivo(`resposta excede o limite de ${maxBytes} bytes (Content-Length: ${anunciado})`);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw erroDefinitivo(`resposta excede o limite de ${maxBytes} bytes`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw erroDefinitivo(`resposta excede o limite de ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readBoundedText(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  return new TextDecoder().decode(await readBoundedBytes(res, maxBytes));
}

export async function readBoundedJson<T>(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<T> {
  return JSON.parse(await readBoundedText(res, maxBytes)) as T;
}

/** Lê no máximo `maxChars` caracteres de uma resposta de erro sem bufferizar corpos ilimitados. */
export async function readTruncatedText(res: Response, maxChars = 500): Promise<string> {
  const maxBytes = maxChars * 4;
  if (!res.body) return (await res.text()).slice(0, maxChars);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const restante = maxBytes - total;
      if (value.byteLength > restante) {
        chunks.push(value.subarray(0, restante));
        total += restante;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out).slice(0, maxChars);
}

/**
 * Executa fetch com `redirect: 'manual'`, seguindo no máximo `maxRedirects` saltos e validando
 * tanto a URL inicial quanto cada cabeçalho `Location` com `validarUrl`.
 */
export async function fetchWithAllowedRedirects(
  url: string,
  init: RequestInit,
  validarUrl: (u: URL) => URL,
  maxRedirects = 3,
): Promise<{ res: Response; finalUrl: string }> {
  let atual = validarUrl(new URL(url));
  for (let saltos = 0; saltos <= maxRedirects; saltos++) {
    const res = await fetch(atual.toString(), { ...init, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(res.status)) return { res, finalUrl: atual.toString() };
    await res.body?.cancel().catch(() => {});
    if (saltos === maxRedirects) {
      throw erroDefinitivo(`muitos redirecionamentos (> ${maxRedirects}) para ${atual.toString()}`);
    }
    const loc = res.headers.get('location');
    if (!loc) throw erroDefinitivo(`redirecionamento HTTP ${res.status} sem Location em ${atual.toString()}`);
    atual = validarUrl(new URL(loc, atual));
  }
  throw erroDefinitivo(`muitos redirecionamentos para ${url}`);
}

export async function fetchHtml(url: string): Promise<string> {
  const origemInicial = new URL(url).origin;
  const validarMesmaOrigem = (u: URL): URL => {
    if (u.protocol !== 'https:' || u.origin !== origemInicial || u.username || u.password) {
      throw erroDefinitivo(`redirecionamento não permitido para ${u.origin}`);
    }
    return u;
  };
  let ultimoErro: unknown;
  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
    try {
      const { res } = await fetchWithAllowedRedirects(
        url,
        {
          headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        validarMesmaOrigem,
        3,
      );
      if (res.ok) return await readBoundedText(res);
      const erro = new Error(`GET ${url} -> HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) throw Object.assign(erro, { definitivo: true });
      ultimoErro = erro;
    } catch (e) {
      if ((e as { definitivo?: boolean }).definitivo) throw e;
      ultimoErro = e;
    }
    if (tentativa < TENTATIVAS) {
      console.error(`⚠ Tentativa ${tentativa}/${TENTATIVAS} falhou para ${url}; aguardando…`);
      await Bun.sleep(4_000 * tentativa);
    }
  }
  throw ultimoErro instanceof Error ? ultimoErro : new Error(String(ultimoErro));
}

/** map assíncrono com no máximo `limite` requisições simultâneas e uma pausa entre elas. */
export async function mapLimitado<T, R>(
  itens: T[],
  limite: number,
  fn: (item: T, i: number) => Promise<R>,
  pausaMs = 250,
): Promise<R[]> {
  const out: R[] = new Array(itens.length);
  let proximo = 0;
  async function trabalhador() {
    while (proximo < itens.length) {
      const i = proximo++;
      out[i] = await fn(itens[i], i);
      if (pausaMs) await Bun.sleep(pausaMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, trabalhador));
  return out;
}

/** GET de JSON com retry nos erros transitórios. `[]`/`{}` vazios são respostas válidas. */
export async function fetchJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  let ultimoErro: unknown;
  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', ...headers },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return await readBoundedJson<T>(res);
      const erro = new Error(`GET ${url} -> HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) throw Object.assign(erro, { definitivo: true });
      ultimoErro = erro;
    } catch (e) {
      if ((e as { definitivo?: boolean }).definitivo) throw e;
      ultimoErro = e;
    }
    if (tentativa < TENTATIVAS) await Bun.sleep(3_000 * tentativa);
  }
  throw ultimoErro instanceof Error ? ultimoErro : new Error(String(ultimoErro));
}
