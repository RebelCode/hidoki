import type { Deps } from '../http.ts';

// The one way the server talks to GitHub and Notion. Both hosts are fixed here, never taken from a
// request, a model or a stored row, so the SSRF guard (services/ssrf.ts), which is for URLs someone
// else chose, has nothing to check; every id that goes into a path is validated by its caller and
// encoded here. The token travels only in the Authorization header and never appears in an error.

export type Provider = 'github' | 'notion';

const ORIGIN: Record<Provider, string> = { github: 'https://api.github.com', notion: 'https://api.notion.com' };
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2 * 1024 * 1024;

export type OutboundRequest = { provider: Provider; method: 'GET' | 'POST' | 'PATCH'; path: string; query?: Record<string, string>; body?: unknown; token: string };
export type OutboundResponse = { status: number; json: unknown };
export type Transport = (req: OutboundRequest & { url: string; headers: Record<string, string> }) => Promise<OutboundResponse>;

export class IntegrationError extends Error {
  // auth: the provider refused the token. unreachable: no answer at all.
  // not_connected: the workspace has no token; not_configured: the channel has no Notion destination.
  kind: 'auth' | 'not_found' | 'forbidden' | 'rate_limited' | 'invalid' | 'unreachable' | 'failed' | 'not_connected' | 'not_configured';
  status: number | null;
  constructor(kind: IntegrationError['kind'], message: string, status: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

// Path segments are encoded one by one, so an id can't add a segment, a query or a fragment.
export const seg = (s: string | number) => encodeURIComponent(String(s));

const NAME: Record<Provider, string> = { github: 'GitHub', notion: 'Notion' };

function headersFor(provider: Provider, token: string, hasBody: boolean): Record<string, string> {
  const h: Record<string, string> = { authorization: `Bearer ${token}`, 'user-agent': 'Hidoki' };
  if (hasBody) h['content-type'] = 'application/json';
  if (provider === 'github') {
    h.accept = 'application/vnd.github+json';
    h['x-github-api-version'] = '2022-11-28';
  } else {
    h['notion-version'] = '2025-09-03';
  }
  return h;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new IntegrationError('failed', 'The answer was too large', res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const fetchTransport: Transport = async (req) => {
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new IntegrationError('unreachable', `${NAME[req.provider]} couldn't be reached`);
  }
  const text = await readCapped(res);
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
};

const transports = new WeakMap<Deps, Transport>();

// Tests answer as GitHub and Notion through this; nothing leaves the process.
export function useIntegrationTransport(deps: Deps, transport: Transport): void {
  transports.set(deps, transport);
}

export async function call<T = any>(deps: Deps, req: OutboundRequest): Promise<T> {
  const url = new URL(req.path, ORIGIN[req.provider]);
  if (url.origin !== ORIGIN[req.provider]) throw new IntegrationError('invalid', 'Bad request path');
  for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
  const transport = transports.get(deps) ?? fetchTransport;
  const res = await transport({ ...req, url: url.toString(), headers: headersFor(req.provider, req.token, req.body !== undefined) });
  if (res.status >= 200 && res.status < 300) return res.json as T;
  const name = NAME[req.provider];
  // The provider's own message can quote the request, so only fixed text leaves this function.
  if (res.status === 401) throw new IntegrationError('auth', `${name} didn't accept the token. An admin can reconnect it.`, 401);
  if (res.status === 404) throw new IntegrationError('not_found', `${name} couldn't find that, or the token can't see it`, 404);
  if (res.status === 403) {
    const limited = req.provider === 'github' && /rate limit/i.test(JSON.stringify(res.json ?? ''));
    throw limited
      ? new IntegrationError('rate_limited', `${name} is rate limiting the token; try again in a few minutes`, 403)
      : new IntegrationError('forbidden', `The token doesn't have permission for that in ${name}`, 403);
  }
  if (res.status === 429) throw new IntegrationError('rate_limited', `${name} is rate limiting the token; try again in a few minutes`, 429);
  if (res.status === 400 || res.status === 422) throw new IntegrationError('invalid', `${name} refused the request`, res.status);
  throw new IntegrationError('failed', `${name} answered with an error (${res.status})`, res.status);
}
