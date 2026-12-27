import { randomUUID } from 'node:crypto';
import { TwistClient, type FetchFn, type Params } from '../../importers/twist/client.ts';

export const TWIST_API = 'https://api.twist.com/api/v3/';

export class TwistAmbiguousError extends Error {}
export class TwistFencedError extends Error {}

export class TwistRevokedError extends Error {
  readonly userId: number;
  constructor(userId: number) {
    super("this person's Twist connection was removed; not sending as them");
    this.userId = userId;
  }
}

export class TwistRateLimited extends Error {
  readonly until: number;
  constructor(until: number) {
    super('Twist rate limit; waiting until ' + new Date(until * 1000).toISOString());
    this.until = until;
  }
}

export class TwistRequestError extends Error {
  readonly status: number;
  constructor(status: number, path: string, detail: string) {
    super(`Twist ${path} failed with HTTP ${status}${detail ? ': ' + detail : ''}`);
    this.status = status;
  }
}

// Whether a read may work a moment later: a rate limit, a fault at Twist or no connection. It says nothing about what was asked.
export const isTransient = (err: any) => err?.status === undefined || err.status === 408 || err.status === 429 || err.status >= 500;

export type WriteGuard = (path: string, body: Record<string, unknown>) => void | Promise<void>;
export type Cooldown = { get(): number | null; set(until: number): void };

export type TwistApiOptions = {
  token: string;
  baseUrl?: string | null;
  fetch?: FetchFn;
  guard?: WriteGuard;
  fence?: () => void;
  cooldown?: Cooldown;
  timeoutMs?: number;
};

const nowSec = () => Math.floor(Date.now() / 1000);

export class TwistApi {
  readonly baseUrl: string;
  calls = 0;
  writes = 0;
  private readonly token: string;
  private readonly doFetch: FetchFn;
  private readonly guard?: WriteGuard;
  private readonly fence?: () => void;
  private readonly cooldown?: Cooldown;
  private readonly timeoutMs: number;
  private readonly client: TwistClient;

  constructor(opts: TwistApiOptions) {
    this.baseUrl = opts.baseUrl || TWIST_API;
    this.token = opts.token;
    const base = opts.fetch ?? fetch;
    this.doFetch = (input, init) => {
      this.calls++;
      return base(input, init);
    };
    this.guard = opts.guard;
    this.fence = opts.fence;
    this.cooldown = opts.cooldown;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.client = new TwistClient({ token: opts.token, baseUrl: this.baseUrl, fetch: this.doFetch, maxRetries: 3, timeoutMs: this.timeoutMs, concurrency: 4 });
  }

  get v4(): string {
    return this.baseUrl.replace(/\/v3\/$/, '/v4/');
  }

  get<T = any>(path: string, params: Params = {}, baseUrl?: string): Promise<T> {
    return this.client.get<T>(path, params, baseUrl ?? this.baseUrl);
  }

  private async beforeWrite(path: string, body: Record<string, unknown>) {
    this.fence?.();
    const until = this.cooldown?.get() ?? null;
    if (until && until > nowSec()) throw new TwistRateLimited(until);
    await this.guard?.(path, body);
    this.fence?.();
  }

  private limited(res: Response): never {
    const header = res.headers.get('retry-after')?.trim() ?? '';
    const seconds = Number(header);
    const date = Date.parse(header);
    const until = header && Number.isFinite(seconds) && seconds > 0 ? nowSec() + Math.ceil(seconds)
      : !Number.isNaN(date) && date > Date.now() ? Math.ceil(date / 1000) : nowSec() + 60;
    this.cooldown?.set(until);
    throw new TwistRateLimited(until);
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    this.writes++;
    try {
      return await this.doFetch(new URL(path, this.baseUrl).toString(), { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw new TwistAmbiguousError(`Twist ${path}: ${(err as Error).message}`);
    }
  }

  async post<T = any>(path: string, body: Record<string, unknown>, precheck?: () => void): Promise<T> {
    await this.beforeWrite(path, body);
    precheck?.();
    const res = await this.send(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 429) {
      await res.arrayBuffer().catch(() => undefined);
      this.limited(res);
    }
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new TwistAmbiguousError(`Twist ${path} answered HTTP ${res.status} but the response could not be read: ${(err as Error).message}`);
    }
    if (res.status >= 500) throw new TwistAmbiguousError(`Twist ${path} failed with HTTP ${res.status}`);
    if (!res.ok) throw new TwistRequestError(res.status, path, text.slice(0, 200));
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new TwistAmbiguousError(`Twist ${path} answered HTTP ${res.status} with a response that is not JSON`);
    }
  }

  async upload(data: Uint8Array<ArrayBuffer>, fileName: string, mime: string): Promise<Record<string, any>> {
    const fields = { attachment_id: randomUUID(), file_name: fileName, file_size: data.byteLength, underlying_type: mime };
    await this.beforeWrite('attachments/upload', fields);
    const form = new FormData();
    form.append('file', new Blob([data], { type: mime }), fileName);
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    const res = await this.send('attachments/upload', { method: 'POST', headers: { Authorization: `Bearer ${this.token}` }, body: form });
    if (res.status === 429) this.limited(res);
    const text = await res.text();
    if (!res.ok) throw new TwistRequestError(res.status, 'attachments/upload', text.slice(0, 200));
    return JSON.parse(text);
  }
}
