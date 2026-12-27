import { errorFrom, HidokiError, retryAfterMs } from './errors.ts';
import { API_VERSION, MCP_TOOLS, OPERATIONS, type OperationId, type Operations } from './generated.ts';
import { agentHelpers, approvalHelpers } from './agent.ts';
import { verifyWebhook } from './webhooks.ts';

export type Token = string | (() => string | Promise<string>);

export type ClientOptions = {
  // The server's origin, such as https://chat.example.com; requests go to /api/v1 under it.
  baseUrl: string;
  // An API token, personal access token, agent key or OAuth access token.
  token?: Token;
  fetch?: typeof fetch;
  // The API version to pin, sent as Hidoki-Version. Problem+json errors need a dated version.
  version?: string;
  // Retries after a 429, a retryable 5xx or a dropped connection. Default 3.
  maxRetries?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  // Stores a replacement token. When the server marks the token as a legacy one being retired (a
  // Sunset header), the client trades it, once, for a current one, switches to it and hands it here.
  // If this throws, it's called again with the same token after each later answer until it returns.
  // The legacy token stops working a day after the trade.
  onTokenExchanged?: (token: string) => void | Promise<void>;
};

type Empty = Record<string, never>;
export type InputOf<K extends OperationId> = Operations[K]['input'];
export type ResponseOf<K extends OperationId> = Operations[K]['response'];
export type CallOptions = { idempotencyKey?: string; signal?: AbortSignal; headers?: Record<string, string> };
type Args<K extends OperationId> = {} extends InputOf<K> ? [input?: InputOf<K> | Empty, options?: CallOptions] : [input: InputOf<K>, options?: CallOptions];

type ItemOf<R> = R extends { data: (infer T)[] } ? T : never;
type ListOps = { [K in OperationId]: ResponseOf<K> extends { nextCursor: string | null; data: unknown[] } ? K : never }[OperationId];

export type HidokiEvent = { id: string; type: string; createdAt: number; workspaceId: number | null; cursor: string; actor: { userId: number; runId: number | null; via: string | null } | null; data: Record<string, unknown> };
export type ResyncEvent = { type: 'resync'; cursor: string };
export type StreamOptions = { after?: string; types?: string[]; channelIds?: number[]; signal?: AbortSignal; reconnectDelayMs?: number };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const backoff = (attempt: number) => Math.min(8000, 250 * 2 ** attempt) * (0.5 + Math.random() / 2);

export class Hidoki {
  readonly baseUrl: string;
  private opts: ClientOptions;
  private doFetch: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private exchanging: Promise<void> | null = null;
  private unsaved: string | null = null;
  private saving = false;

  constructor(opts: ClientOptions) {
    this.opts = opts;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? defaultSleep;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Headers> {
    const h = new Headers({ accept: 'application/json', 'hidoki-version': this.opts.version ?? API_VERSION, ...extra });
    const t = this.opts.token;
    const token = typeof t === 'function' ? await t() : t;
    if (token) h.set('authorization', `Bearer ${token}`);
    return h;
  }

  private url(operationId: OperationId, input: { params?: Record<string, unknown>; query?: Record<string, unknown> }): string {
    const op = OPERATIONS[operationId];
    const path = op.path.replace(/\{(\w+)\}/g, (_, name) => {
      const v = input.params?.[name];
      if (v === undefined || v === null) throw new TypeError(`${operationId} needs params.${name}`);
      const s = String(v);
      // A dot segment would retarget the request (/threads/../workspaces/1/export), so ids must be
      // positive integers and strings can't be empty, ".", ".." or contain a path separator.
      if (op.paramTypes[name] === 'integer' ? !/^[1-9]\d*$/.test(s) : s === '' || s === '.' || s === '..' || /[\\/]/.test(s)) {
        throw new TypeError(`${operationId} params.${name} isn't a valid value`);
      }
      return encodeURIComponent(s).replaceAll('.', '%2E');
    });
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(input.query ?? {})) {
      if (v === undefined || v === null) continue;
      qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const q = qs.toString();
    return `${this.baseUrl}/api/v1${path}${q ? '?' + q : ''}`;
  }

  // One fetch with the retry policy: a 429 always retries (the request wasn't processed); other
  // failures retry only when repeating the request is safe, which means a GET, a DELETE, or a POST
  // that carries an idempotency key (reused on every attempt).
  private async send(method: string, url: string, init: { headers: () => Promise<Headers>; body?: string; signal?: AbortSignal; safe: boolean }): Promise<Response> {
    const max = this.opts.maxRetries ?? 3;
    const cap = this.opts.maxRetryDelayMs ?? 60_000;
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null;
      let failure: unknown;
      try {
        res = await this.doFetch(url, { method, headers: await init.headers(), body: init.body, signal: init.signal });
      } catch (err) {
        if (init.signal?.aborted) throw err;
        failure = err;
      }
      if (res?.ok) {
        await this.exchangeIfRetiring(res);
        return res;
      }
      const retryable = res
        ? res.status === 429 || (init.safe && (res.status === 503 || res.status === 502 || res.status === 504 || res.status === 500))
        : init.safe;
      if (!retryable || attempt >= max) {
        if (res) throw await errorFrom(res);
        throw failure;
      }
      const wait = res ? retryAfterMs(res) : null;
      await res?.body?.cancel().catch(() => {});
      await this.sleep(Math.min(cap, wait ?? backoff(attempt)));
    }
  }

  // The trade is itself a call on the legacy token, so its own Sunset answer finds it in progress.
  // The server trades a legacy token only once, so the new one is kept in memory until it's stored.
  private async exchangeIfRetiring(res: Response): Promise<void> {
    const store = this.opts.onTokenExchanged;
    if (!store) return;
    if (this.saving) return;
    if (this.unsaved) return this.save(store, this.unsaved);
    if (this.exchanging || !res.headers.has('sunset')) return;
    this.exchanging = (async () => {
      // A replayed answer carries no token (secretShownOnce); never swap in a blank one.
      const token = ((await this.call('exchangeLegacyToken')) as { token?: unknown } | undefined)?.token;
      if (typeof token !== 'string' || !token) throw new Error('The exchange answered without a token');
      this.opts = { ...this.opts, token };
      await this.save(store, token);
    })();
    try {
      await this.exchanging;
    } catch (err) {
      // A refusal (already exchanged, not legacy) is final; a dropped connection or a 5xx is tried again.
      if (!(err instanceof HidokiError) || err.retryable) this.exchanging = null;
    }
  }

  // A store that itself calls the client finds saving set and isn't called again from inside.
  private async save(store: (token: string) => void | Promise<void>, token: string): Promise<void> {
    this.unsaved = token;
    this.saving = true;
    try {
      await store(token);
      this.unsaved = null;
    } catch {
      // Kept in unsaved: the next answer calls the store again.
    } finally {
      this.saving = false;
    }
  }

  // Calls one operation by its operationId. Input is { params, query, body }; the result is the
  // parsed JSON body, or undefined for a 204. Failures throw HidokiError.
  async call<K extends OperationId>(operationId: K, ...args: Args<K>): Promise<ResponseOf<K>> {
    const [input = {}, options = {}] = args as [any?, CallOptions?];
    const op = OPERATIONS[operationId];
    if (!op) throw new TypeError(`Unknown operation ${operationId}`);
    const hasBody = op.body && input.body !== undefined;
    const key = op.method === 'POST' ? (options.idempotencyKey ?? crypto.randomUUID()) : options.idempotencyKey;
    const extra: Record<string, string> = { ...options.headers };
    if (hasBody) extra['content-type'] = 'application/json';
    if (key) extra['idempotency-key'] = key;
    const res = await this.send(op.method, this.url(operationId, input), {
      headers: () => this.headers(extra),
      body: hasBody ? JSON.stringify(input.body) : undefined,
      signal: options.signal,
      safe: op.method === 'GET' || op.method === 'DELETE' || op.method === 'PUT' || !!key,
    });
    if (res.status === 204) return undefined as ResponseOf<K>;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as ResponseOf<K>;
  }

  // Walks a cursor list to its end: for await (const t of hidoki.paginate('listChannelThreads', { params: { id } })).
  async *paginate<K extends ListOps>(operationId: K, ...args: Args<K>): AsyncGenerator<ItemOf<ResponseOf<K>>, void, undefined> {
    const [input = {}, options] = args as [any?, CallOptions?];
    let cursor: string | undefined = input.query?.cursor;
    for (;;) {
      const page: any = await this.call(operationId as OperationId, { ...input, query: { ...input.query, ...(cursor ? { cursor } : {}) } } as never, options);
      yield* page.data;
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    }
  }

  // The MCP tool of that name as a plain call: the same arguments the tool takes, the same route
  // behind it. Arguments named in the tool's rename table go to path parameters; the rest go to
  // the query of a GET or the body of a write.
  async tool(name: string, args: Record<string, unknown> = {}, options?: CallOptions): Promise<unknown> {
    const tool = MCP_TOOLS[name];
    if (!tool) throw new TypeError(`No tool named ${name}`);
    const op = OPERATIONS[tool.operationId];
    const params: Record<string, unknown> = {};
    const rest: Record<string, unknown> = { ...args };
    for (const p of op.params) {
      const arg = tool.rename[p] ?? p;
      params[p] = rest[arg];
      delete rest[arg];
    }
    const input: Record<string, unknown> = { params };
    if (op.method === 'GET' || op.method === 'DELETE') {
      const query: Record<string, unknown> = {};
      for (const q of op.query) if (q in rest) query[q] = rest[q];
      input.query = query;
    } else {
      input.body = rest;
    }
    return this.call(tool.operationId, input as never, options);
  }

  readonly events = {
    poll: (workspaceId: number, query: { after?: string; types?: string; channelIds?: string; limit?: number } = {}, options?: CallOptions) =>
      this.call('listEvents', { params: { ws: workspaceId }, query } as never, options),
    // The workspace's event feed over SSE. It reconnects with Last-Event-ID after a dropped
    // connection or a retryable failure, so no event is skipped; a { type: 'resync' } item means the
    // cursor fell out of retention and the caller should reload what it shows.
    stream: (workspaceId: number, opts: StreamOptions = {}): AsyncGenerator<HidokiEvent | ResyncEvent, void, undefined> => this.stream(workspaceId, opts),
  };

  readonly webhooks = { verify: verifyWebhook };
  readonly agent = agentHelpers(this);
  readonly approvals = approvalHelpers(this);

  private async *stream(workspaceId: number, opts: StreamOptions): AsyncGenerator<HidokiEvent | ResyncEvent, void, undefined> {
    let last = opts.after;
    let failures = 0;
    const query: Record<string, unknown> = {};
    if (opts.types?.length) query.types = opts.types;
    if (opts.channelIds?.length) query.channelIds = opts.channelIds;
    const url = this.url('streamEvents', { params: { ws: workspaceId }, query });
    let delay = opts.reconnectDelayMs ?? 3000;
    while (!opts.signal?.aborted) {
      try {
        const res = await this.send('GET', url, {
          headers: () => this.headers({ accept: 'text/event-stream', ...(last ? { 'last-event-id': last } : {}) }),
          signal: opts.signal, safe: true,
        });
        failures = 0;
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true }).replaceAll('\r\n', '\n');
          let end: number;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            let data = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('id:')) last = line.slice(3).trim();
              else if (line.startsWith('retry:')) delay = Number(line.slice(6)) || delay;
              else if (line.startsWith('data:')) data += line.slice(5).trimStart();
            }
            if (data) yield JSON.parse(data) as HidokiEvent | ResyncEvent;
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (err instanceof HidokiError && !err.retryable) throw err;
        if (++failures > (this.opts.maxRetries ?? 3) + 5) throw err;
      }
      if (opts.signal?.aborted) return;
      await this.sleep(delay);
    }
  }

  // Polls an approval until a person decides it (or it expires or is withdrawn).
  async waitForApproval(id: number, opts: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ResponseOf<'getApproval'>> {
    const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
    for (;;) {
      const a = (await this.call('getApproval', { params: { id } } as never, { signal: opts.signal })) as ResponseOf<'getApproval'> & { status: string };
      if (a.status !== 'pending' && a.status !== 'executing') return a;
      if (Date.now() >= deadline) throw new HidokiError(408, { code: 'timeout', detail: `Approval ${id} is still pending` });
      await this.sleep(opts.intervalMs ?? 2000);
    }
  }
}
