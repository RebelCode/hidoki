import { request } from 'node:https';
import { BRAND } from '../brand.ts';
import { MAGIC } from './files.ts';
import { hostOf, pinnedLookup, resolvePinned, SsrfError, systemLookup, type Addr, type Lookup } from './ssrf.ts';

// Fetches an image someone embedded in a post from its own host, so a reader's browser never
// contacts that host. The destination is checked with the shared SSRF guard (services/ssrf.ts)
// before every hop, the connection is pinned to the address that was checked, and redirects are
// followed by hand, at most three, each one checked the same way. Nothing about the reader goes
// upstream: no cookie, no Authorization, no Referer, a fixed User-Agent.

export const PROXY_MAX_BYTES = 10 * 1024 * 1024;
export const PROXY_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 4096;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const isAvif = (b: Buffer) => {
  if (b.length < 16 || b.toString('latin1', 4, 8) !== 'ftyp') return false;
  const end = Math.min(b.readUInt32BE(0), b.length);
  for (let i = 8; i + 4 <= end; i += 4) {
    if (i === 12) continue; // minor version
    const brand = b.toString('latin1', i, i + 4);
    if (brand === 'avif' || brand === 'avis') return true;
  }
  return false;
};

const SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  'image/png': MAGIC['image/png']!,
  'image/jpeg': MAGIC['image/jpeg']!,
  'image/gif': MAGIC['image/gif']!,
  'image/webp': MAGIC['image/webp']!,
  'image/avif': isAvif,
};

export const PROXY_MIMES = Object.keys(SIGNATURES);

// The type the bytes prove, or null when they aren't one of the allowed images.
export const sniffImage = (b: Buffer): string | null => PROXY_MIMES.find((m) => SIGNATURES[m]!(b)) ?? null;

export class ProxyError extends Error {
  status: 400 | 413 | 415 | 502 | 503;
  constructor(status: ProxyError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

export type UpstreamResponse = { status: number; headers: Record<string, string | undefined>; body: AsyncIterable<Uint8Array>; destroy: () => void };
export type Transport = (req: { url: URL; pin: Addr; headers: Record<string, string>; signal: AbortSignal }) => Promise<UpstreamResponse>;

const UPSTREAM_HEADERS = {
  'user-agent': `Mozilla/5.0 (compatible; ${BRAND.name}-image-proxy)`,
  accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif',
  'accept-encoding': 'identity',
};

const httpsTransport: Transport = ({ url, pin, headers, signal }) =>
  new Promise((resolve, reject) => {
    const req = request(
      { method: 'GET', hostname: hostOf(url), path: url.pathname + url.search, headers, signal, agent: false, lookup: pinnedLookup(pin) },
      (res) => {
        const out: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) out[k] = Array.isArray(v) ? v.join(', ') : v;
        // A reset before the body is read, or after a redirect drops it, must not go unhandled;
        // a reset while reading still ends the read with an error.
        res.on('error', () => {});
        resolve({ status: res.statusCode ?? 0, headers: out, body: res, destroy: () => res.destroy() });
      },
    );
    req.on('error', reject);
    req.end();
  });

// Swapped out by tests, so no test reaches a real host.
export const proxyNet: { lookup: Lookup; transport: Transport; timeoutMs: number } = { lookup: systemLookup, transport: httpsTransport, timeoutMs: PROXY_TIMEOUT_MS };

// Absolute https, no credentials, the default port. A hop that fails this is refused with status.
function checkUrl(raw: string, status: 400 | 502): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProxyError(status, 'Not an absolute URL');
  }
  if (url.protocol !== 'https:') throw new ProxyError(status, 'Only https images can be shown');
  if (url.username || url.password) throw new ProxyError(status, 'The URL carries credentials');
  if (url.port) throw new ProxyError(status, 'The URL uses a non-default port');
  return url;
}

// Bytes the proxy holds at once, across everyone's requests: a fetch takes its bytes as they arrive,
// and whoever gets the image gives them back once it has been sent.
export class ByteBudget {
  max: number;
  held = 0;

  constructor(max: number) {
    this.max = max;
  }

  take(n: number): boolean {
    if (this.held + n > this.max) return false;
    this.held += n;
    return true;
  }

  give(n: number): void {
    this.held = Math.max(0, this.held - n);
  }
}

export async function fetchProxiedImage(raw: string, net = proxyNet, budget?: Pick<ByteBudget, 'take' | 'give'>): Promise<{ mime: string; data: Buffer }> {
  if (!raw || raw.length > MAX_URL_LENGTH) throw new ProxyError(400, 'Send the image URL as url');
  let url = checkUrl(raw, 400);
  const signal = AbortSignal.timeout(net.timeoutMs);
  const expired = new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new ProxyError(502, 'The image host took too long')), { once: true }));
  expired.catch(() => {});
  const within = <T>(p: Promise<T>) => Promise.race([p, expired]);

  for (let hop = 0; ; hop++) {
    let pin: Addr;
    try {
      pin = await within(resolvePinned(url, net.lookup));
    } catch (err) {
      if (err instanceof ProxyError) throw err;
      // The address the URL names is refused as a bad URL; one an upstream redirect leads to is its error.
      if (err instanceof SsrfError) throw new ProxyError(hop === 0 ? 400 : 502, err.message);
      throw new ProxyError(502, "The image host couldn't be reached");
    }
    let res: UpstreamResponse;
    try {
      res = await within(net.transport({ url, pin, headers: { ...UPSTREAM_HEADERS }, signal }));
    } catch (err) {
      throw err instanceof ProxyError ? err : new ProxyError(502, "The image host couldn't be reached");
    }
    if (REDIRECTS.has(res.status)) {
      res.destroy();
      const location = res.headers.location;
      if (!location || hop >= MAX_REDIRECTS) throw new ProxyError(502, 'The image host redirected too often');
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new ProxyError(502, 'The image host redirected to an invalid URL');
      }
      url = checkUrl(next.href, 502);
      continue;
    }
    try {
      if (res.status < 200 || res.status >= 300) throw new ProxyError(502, `The image host answered ${res.status}`);
      const declared = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (!SIGNATURES[declared]) throw new ProxyError(415, 'Not an allowed image type');
      if (Number(res.headers['content-length']) > PROXY_MAX_BYTES) throw new ProxyError(413, 'The image is too large');
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        const it = res.body[Symbol.asyncIterator]();
        for (;;) {
          const next = await within(it.next());
          if (next.done) break;
          if (size + next.value.length > PROXY_MAX_BYTES) throw new ProxyError(413, 'The image is too large');
          if (budget && !budget.take(next.value.length)) throw new ProxyError(503, 'The image proxy is busy');
          size += next.value.length;
          chunks.push(Buffer.from(next.value));
        }
        const data = Buffer.concat(chunks);
        const mime = sniffImage(data);
        if (!mime) throw new ProxyError(415, 'Not an allowed image type');
        return { mime, data };
      } catch (err) {
        budget?.give(size);
        throw err;
      }
    } catch (err) {
      res.destroy();
      throw err instanceof ProxyError ? err : new ProxyError(502, 'The image download failed');
    }
  }
}
