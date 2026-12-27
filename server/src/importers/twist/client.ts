import { downloadToFile, safeDownload, type DownloadOptions } from './download.ts';

export type FetchFn = typeof fetch;

export interface ClientOptions {
  token: string;
  baseUrl?: string;
  fetch?: FetchFn;
  concurrency?: number;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
}

export type Params = Record<string, string | number | boolean | undefined | null>;

export class TwistHttpError extends Error {
  readonly status: number;
  readonly path: string;
  readonly code: number | null;

  constructor(status: number, path: string, code: number | null = null) {
    super(`Twist API ${path} failed with HTTP ${status}`);
    this.status = status;
    this.path = path;
    this.code = code;
  }
}

async function errorCode(res: Response): Promise<number | null> {
  const body = (await res.json().catch(() => null)) as { error_code?: unknown } | null;
  return typeof body?.error_code === 'number' ? body.error_code : null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class TwistClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly doFetch: FetchFn;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly limit: number;
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(opts: ClientOptions) {
    this.token = opts.token;
    this.baseUrl = opts.baseUrl ?? 'https://api.twist.com/api/v3/';
    this.doFetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 6;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
    this.limit = opts.concurrency ?? 4;
  }

  async get<T = unknown>(path: string, params: Params = {}, baseUrl = this.baseUrl): Promise<T> {
    const url = new URL(path, baseUrl);
    if (url.origin !== new URL(baseUrl).origin) throw new Error('request path escapes the API origin');
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const res = await this.withSlot(() => this.attempt(url.toString(), path));
    return (await res.json()) as T;
  }

  download(url: string, opts: DownloadOptions = {}) {
    return this.withSlot(() => safeDownload(url, opts));
  }

  downloadToFile(url: string, dest: string, opts: DownloadOptions = {}) {
    return this.withSlot(() => downloadToFile(url, dest, opts));
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  private async attempt(url: string, label: string): Promise<Response> {
    for (let n = 0; ; n++) {
      let res: Response | undefined;
      try {
        res = await this.doFetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (n >= this.maxRetries) throw err;
        await sleep(this.backoff(n));
        continue;
      }
      if (res.ok) return res;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) throw new TwistHttpError(res.status, label, await errorCode(res));
      if (n >= this.maxRetries) throw new TwistHttpError(res.status, label);
      const retryAfter = Number(res.headers.get('retry-after'));
      await res.arrayBuffer().catch(() => undefined);
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : this.backoff(n));
    }
  }

  private backoff(n: number): number {
    return this.baseDelayMs * 2 ** n * (0.75 + Math.random() * 0.5);
  }
}
