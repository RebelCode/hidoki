import type { RealtimeEvent } from '../api/types.ts';

export interface SocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

export type RealtimeStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface RealtimeOptions {
  url: string;
  createSocket?: (url: string) => SocketLike;
  onEvent: (event: RealtimeEvent) => void;
  onStatus?: (status: RealtimeStatus) => void;
  onReconnect?: () => void;
  pingMs?: number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 500 * 2 ** attempt);
  return Math.round(base / 2 + (random() * base) / 2);
}

export class RealtimeClient {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private everOpened = false;
  private stopped = false;
  private retryTimer: unknown = null;
  private pingTimer: unknown = null;
  private readonly opts: Required<Omit<RealtimeOptions, 'onStatus' | 'onReconnect'>> & Pick<RealtimeOptions, 'onStatus' | 'onReconnect'>;

  constructor(opts: RealtimeOptions) {
    this.opts = {
      ...opts,
      createSocket: opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike),
      pingMs: opts.pingMs ?? 25_000,
      random: opts.random ?? Math.random,
      setTimer: opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: opts.clearTimer ?? ((id) => clearTimeout(id as number)),
    };
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const s = this.socket;
    this.socket = null;
    s?.close();
    this.opts.onStatus?.('closed');
  }

  send(msg: object): void {
    if (this.socket && this.socket.readyState === 1) this.socket.send(JSON.stringify(msg));
  }

  reconnectNow(): void {
    if (this.stopped) return;
    if (this.socket && this.socket.readyState === 1) return;
    this.clearTimers();
    this.attempt = 0;
    this.connect();
  }

  private connect(): void {
    this.opts.onStatus?.(this.everOpened ? 'reconnecting' : 'connecting');
    const s = this.opts.createSocket(this.opts.url);
    this.socket = s;
    s.onopen = () => {
      if (this.socket !== s) return;
      const wasReconnect = this.everOpened;
      this.everOpened = true;
      this.attempt = 0;
      this.opts.onStatus?.('open');
      this.schedulePing();
      if (wasReconnect) this.opts.onReconnect?.();
    };
    s.onmessage = (ev) => {
      if (this.socket !== s) return;
      let parsed: RealtimeEvent | null = null;
      try {
        parsed = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (parsed && typeof parsed.type === 'string' && parsed.type !== 'pong') this.opts.onEvent(parsed);
    };
    s.onerror = () => {};
    s.onclose = () => {
      if (this.socket !== s) return;
      this.socket = null;
      this.clearTimers();
      if (this.stopped) return;
      this.opts.onStatus?.('reconnecting');
      const delay = backoffDelay(this.attempt++, this.opts.random);
      this.retryTimer = this.opts.setTimer(() => this.connect(), delay);
    };
  }

  private schedulePing(): void {
    this.pingTimer = this.opts.setTimer(() => {
      this.send({ type: 'ping' });
      this.schedulePing();
    }, this.opts.pingMs);
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) this.opts.clearTimer(this.retryTimer);
    if (this.pingTimer !== null) this.opts.clearTimer(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
  }
}
