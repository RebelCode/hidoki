import { describe, expect, it } from 'vitest';
import { backoffDelay, RealtimeClient, type SocketLike } from './client.ts';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; this.onclose?.({}); }
  open() { this.readyState = 1; this.onopen?.({}); }
  drop() { this.readyState = 3; this.onclose?.({}); }
  message(data: unknown) { this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; id: number; cleared?: boolean }[] = [];
  const events: unknown[] = [];
  const statuses: string[] = [];
  let reconnects = 0;
  let seq = 0;
  const client = new RealtimeClient({
    url: 'ws://x/api/v1/ws',
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    onEvent: (e) => events.push(e),
    onStatus: (s) => statuses.push(s),
    onReconnect: () => reconnects++,
    random: () => 0.5,
    setTimer: (fn, ms) => { const t = { fn, ms, id: ++seq }; timers.push(t); return t.id; },
    clearTimer: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
  });
  const runRetry = () => {
    const t = timers.filter((x) => !x.cleared && x.ms !== 25_000).at(-1)!;
    t.cleared = true;
    t.fn();
    return t.ms;
  };
  return { client, sockets, timers, events, statuses, runRetry, reconnects: () => reconnects };
}

describe('backoffDelay', () => {
  it('doubles and caps at 30s with jitter in the upper half', () => {
    expect(backoffDelay(0, () => 0)).toBe(250);
    expect(backoffDelay(0, () => 1)).toBe(500);
    expect(backoffDelay(3, () => 1)).toBe(4000);
    expect(backoffDelay(20, () => 1)).toBe(30_000);
    expect(backoffDelay(20, () => 0)).toBe(15_000);
  });
});

describe('RealtimeClient', () => {
  it('delivers parsed events and ignores junk and pongs', () => {
    const h = harness();
    h.client.start();
    h.sockets[0].open();
    h.sockets[0].message({ type: 'comment.created', workspaceId: 1, data: { id: 1 } });
    h.sockets[0].message('not json');
    h.sockets[0].message({ type: 'pong', data: {} });
    h.sockets[0].message({ nope: true });
    expect(h.events).toEqual([{ type: 'comment.created', workspaceId: 1, data: { id: 1 } }]);
    expect(h.statuses).toEqual(['connecting', 'open']);
  });

  it('reconnects with growing backoff and runs catch-up only after a reconnect', () => {
    const h = harness();
    h.client.start();
    h.sockets[0].open();
    expect(h.reconnects()).toBe(0);
    h.sockets[0].drop();
    expect(h.statuses.at(-1)).toBe('reconnecting');
    const d1 = h.runRetry();
    h.sockets[1].drop();
    const d2 = h.runRetry();
    expect(d2).toBeGreaterThan(d1);
    h.sockets[2].open();
    expect(h.reconnects()).toBe(1);
    h.sockets[2].drop();
    expect(h.runRetry()).toBe(d1);
  });

  it('stops for good on stop() and does not schedule retries', () => {
    const h = harness();
    h.client.start();
    h.sockets[0].open();
    h.client.stop();
    expect(h.timers.filter((t) => !t.cleared && t.ms !== 25_000)).toHaveLength(0);
    expect(h.statuses.at(-1)).toBe('closed');
  });

  it('sends pings on a timer and typing on demand', () => {
    const h = harness();
    h.client.start();
    h.sockets[0].open();
    h.client.send({ type: 'typing', threadId: 4 });
    h.timers.find((t) => t.ms === 25_000)!.fn();
    expect(h.sockets[0].sent.map((s) => JSON.parse(s).type)).toEqual(['typing', 'ping']);
  });

  it('falls back to the global WebSocket when no factory is given', () => {
    const made: string[] = [];
    const original = globalThis.WebSocket;
    globalThis.WebSocket = class { constructor(url: string) { made.push(url); } close() {} } as unknown as typeof WebSocket;
    try {
      const c = new RealtimeClient({ url: 'ws://x/api/v1/ws', createSocket: undefined, onEvent: () => {} });
      c.start();
      c.stop();
    } finally {
      globalThis.WebSocket = original;
    }
    expect(made).toEqual(['ws://x/api/v1/ws']);
  });

  it('ignores events from a socket it has replaced', () => {
    const h = harness();
    h.client.start();
    const first = h.sockets[0];
    first.open();
    h.client.stop();
    h.client.start();
    first.message({ type: 'thread.updated', data: {} });
    expect(h.events).toHaveLength(0);
  });
});
