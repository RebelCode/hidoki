import { z } from 'zod';
import { problem } from '../api/problems.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { one, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { Semaphore, TokenBucket } from '../ratelimit.ts';
import { ByteBudget, fetchProxiedImage, ProxyError } from '../services/image-proxy.ts';

// Per person: a thread full of images loads in one go, and the browser keeps each answer for a day.
const BURST = 240;
const PER_SECOND = 4;
// Upstream fetches at once, shared by everyone and held only while fetching. A person has a few
// turns of their own, held from the fetch until the reader has the last byte or goes away, so a
// person's unread answers hold up only that person; their further requests wait in their own queue.
// The limits are the owning person's, so an agent spends its owner's.
const SLOTS = 16;
const QUEUE = 64;
const PER_USER = 6;
const PER_USER_QUEUE = 64;
const CHUNK = 64 * 1024;

// Swapped by tests. Image bytes held at once, across everyone and per person, and how long a reader
// has to take an answer: in all, and between two pieces.
export const proxyLimits = { heldBytes: 128 * 1024 * 1024, personBytes: 32 * 1024 * 1024, sendDeadlineMs: 30_000, sendIdleMs: 10_000 };

// A semaphore per key, dropped once nobody holds or waits on it.
class KeyedSemaphores {
  map = new Map<number, Semaphore>();
  max: number;
  maxQueue: number;

  constructor(max: number, maxQueue: number) {
    this.max = max;
    this.maxQueue = maxQueue;
  }

  async acquire(key: number): Promise<(() => void) | null> {
    let s = this.map.get(key);
    if (!s) this.map.set(key, (s = new Semaphore(this.max, this.maxQueue)));
    const sem = s;
    const release = await sem.acquire();
    if (!release) return null;
    return () => {
      release();
      if (!sem.active && !sem.queue.length && this.map.get(key) === sem) this.map.delete(key);
    };
  }
}

// A byte budget per person, dropped once it holds nothing.
class KeyedBudgets {
  map = new Map<number, ByteBudget>();

  // Takes from the person's budget and the shared one together, or from neither.
  for(key: number, shared: ByteBudget): { take(n: number): boolean; give(n: number): void } {
    const own = () => {
      let b = this.map.get(key);
      if (!b) this.map.set(key, (b = new ByteBudget(proxyLimits.personBytes)));
      return b;
    };
    return {
      take: (n) => {
        const b = own();
        if (!b.take(n)) return false;
        if (shared.take(n)) return true;
        b.give(n);
        return false;
      },
      give: (n) => {
        const b = this.map.get(key);
        b?.give(n);
        if (b && !b.held) this.map.delete(key);
        shared.give(n);
      },
    };
  }
}

type Limits = { bucket: TokenBucket; slots: Semaphore; people: KeyedSemaphores; bytes: ByteBudget; personBytes: KeyedBudgets };
const limits = new WeakMap<Deps, Limits>();
export function proxyLimitsFor(deps: Deps): Limits {
  let l = limits.get(deps);
  if (!l) {
    limits.set(deps, (l = {
      bucket: new TokenBucket(BURST, PER_SECOND),
      slots: new Semaphore(SLOTS, QUEUE),
      people: new KeyedSemaphores(PER_USER, PER_USER_QUEUE),
      bytes: new ByteBudget(proxyLimits.heldBytes),
      personBytes: new KeyedBudgets(),
    }));
  }
  l.bytes.max = proxyLimits.heldBytes;
  return l;
}

// The person who answers for the caller: an agent's owner, else whoever created it.
function payer(db: DB, user: UserRow): number {
  if (user.kind === 'human') return user.id;
  const agent = one<{ owner_id: number | null; created_by: number | null }>(db, 'SELECT owner_id, created_by FROM agents WHERE user_id = ?', user.id);
  return agent?.owner_id ?? agent?.created_by ?? user.id;
}

// The image in small copies, as fast as the reader takes them. done runs once: when the last piece
// is handed over, the reader goes away, or a deadline passes (the whole answer, or the wait for the
// reader to take the next piece), which ends the response.
function sendOnce(image: Buffer, done: () => void): ReadableStream<Uint8Array> {
  let data: Buffer | null = image;
  let at = 0;
  let total: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    clearTimeout(total);
    clearTimeout(idle);
    data = null;
    done();
  };
  const timer = (ms: number, controller: ReadableStreamDefaultController<Uint8Array>) => {
    const t = setTimeout(() => {
      finish();
      controller.error(new Error('The reader took too long'));
    }, ms);
    t.unref?.();
    return t;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      total = timer(proxyLimits.sendDeadlineMs, controller);
      idle = timer(proxyLimits.sendIdleMs, controller);
    },
    pull(controller) {
      if (!data) return;
      clearTimeout(idle);
      const end = Math.min(at + CHUNK, data.length);
      controller.enqueue(new Uint8Array(data.subarray(at, end)));
      at = end;
      if (at < data.length) {
        idle = timer(proxyLimits.sendIdleMs, controller);
        return;
      }
      controller.close();
      finish();
    },
    cancel: finish,
  }, { highWaterMark: 0 });
}

const SLUG = { 400: 'bad-request', 413: 'too-large', 415: 'unsupported-media-type', 502: 'bad-gateway', 503: 'busy' } as const;

export const mediaOperations: RouteEntry[] = [defineRoute({
  operationId: 'proxyMedia',
  method: 'GET',
  path: '/media/proxy',
  summary: "Fetch an external https image through the server, so the reader's address never reaches its host",
  tags: ['files'],
  scopes: ['files:read'],
  // Missing reads as empty, so it gets the proxy's own 400 rather than a validation error.
  query: z.object({ url: z.preprocess((v) => (typeof v === 'string' ? v : ''), z.string()) }),
  problems: ['bad-request', 'too-large', 'unsupported-media-type', 'bad-gateway', 'rate-limited', 'busy'],
  handler: async (ctx) => {
    const l = proxyLimitsFor(ctx.deps);
    const person = payer(ctx.deps.db, ctx.user!);
    // Spent at admission, so requests arriving together can't all pass on the same remaining allowance.
    if (!l.bucket.take(String(person))) throw problem('rate-limited', { headers: { 'retry-after': '1' } });
    const budget = l.personBytes.for(person, l.bytes);
    let mine: (() => void) | null = null;
    let bytes = 0;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      budget.give(bytes);
      mine?.();
    };
    let sending = false;
    try {
      mine = await l.people.acquire(person);
      if (!mine) throw problem('rate-limited', { headers: { 'retry-after': '1' } });
      const slot = await l.slots.acquire();
      if (!slot) throw problem('busy', { headers: { 'retry-after': '1' } });
      let img: { mime: string; data: Buffer };
      try {
        img = await fetchProxiedImage(ctx.input.query.url, undefined, budget);
      } catch (err) {
        if (err instanceof ProxyError) throw problem(SLUG[err.status], { detail: err.message, ...(err.status === 503 ? { headers: { 'retry-after': '1' } } : {}) });
        throw err;
      } finally {
        // The shared turn is for fetching only; sending is held by the person's turn and bytes.
        slot();
      }
      bytes = img.data.length;
      const headers = {
        'content-type': img.mime,
        'content-length': String(img.data.length),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
        'content-disposition': 'inline',
      };
      // HEAD drops the body unread, so nothing waits on a reader.
      if (ctx.c.req.method === 'HEAD') return new Response(null, { headers });
      sending = true;
      return new Response(sendOnce(img.data, release), { headers });
    } finally {
      if (!sending) release();
    }
  },
})];
