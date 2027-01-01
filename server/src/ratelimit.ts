import { createHmac, randomBytes } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { registryEntry } from './api/idempotency.ts';
import { batchCost } from './api/registry.ts';
import { isScoped } from './auth/credentials.ts';
import { problem } from './api/problems.ts';
import { CURRENT_VERSION, renderProblem } from './api/versions.ts';
import { newRequestId } from './auth/middleware.ts';
import { getSetting, one, run, type DB } from './db/db.ts';
import { errorBody } from './errors.ts';
import { clientKey, type Api, type Auth, type Deps, type Env } from './http.ts';

const MAX_ENTRIES = 20_000;
const SWEEP_EVERY_MS = 60_000;

class Lru<V> {
  map = new Map<string, V>();
  max: number;
  active: (v: V) => boolean;
  swept = 0;

  constructor(max: number, active: (v: V) => boolean = () => false) {
    this.max = max;
    this.active = active;
  }


  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, v: V): boolean {
    this.map.delete(key);
    this.map.set(key, v);
    for (const [k, old] of this.map) {
      if (this.map.size <= this.max) break;
      if (k !== key && !this.active(old)) this.map.delete(k);
    }
    if (this.map.size <= this.max) return true;
    this.map.delete(key);
    return false;
  }

  sweep(t: number, stale: (v: V) => boolean): void {
    if (t - this.swept < SWEEP_EVERY_MS) return;
    this.swept = t;
    for (const [k, v] of this.map) if (stale(v)) this.map.delete(k);
  }
}

export class RateLimiter {
  limit: number;
  windowMs: number;
  now: () => number;
  maxEntries: number;
  namespaces = new Map<string, Lru<{ count: number; reset: number }>>();

  constructor(limit: number, windowMs: number, opts: { now?: () => number; maxEntries?: number } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = opts.now ?? Date.now;
    this.maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  }

  hit(namespace: string, key: string): boolean {
    const t = this.now();
    let hits = this.namespaces.get(namespace);
    if (!hits) this.namespaces.set(namespace, (hits = new Lru(this.maxEntries, (v) => v.reset > this.now())));
    hits.sweep(t, (v) => v.reset <= t);
    const entry = hits.get(key);
    if (!entry || entry.reset <= t) {
      return hits.set(key, { count: 1, reset: t + this.windowMs }) && 1 <= this.limit;
    }
    entry.count++;
    return entry.count <= this.limit;
  }

}

type Slot = { failures: number; reset: number; inflight: number; owner: string };
export type LoginHold = { fail(): void; clear(): void; release(): void };

export class LoginLimiter {
  limit: number;
  windowMs: number;
  now: () => number;
  maxEntries: number;
  slots = new Map<string, Slot>();
  owners = new Map<string, number>();
  swept = 0;

  constructor(limit: number, windowMs: number, opts: { now?: () => number; maxEntries?: number } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = opts.now ?? Date.now;
    this.maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  }

  private active(s: Slot, t: number) {
    return s.inflight > 0 || (s.failures > 0 && s.reset > t);
  }

  private drop(key: string) {
    const s = this.slots.get(key);
    if (!s) return;
    this.slots.delete(key);
    const n = (this.owners.get(s.owner) ?? 1) - 1;
    if (n > 0) this.owners.set(s.owner, n);
    else this.owners.delete(s.owner);
  }

  private makeRoom(owner: string, t: number): boolean {
    for (const [k, s] of this.slots) {
      if (!this.active(s, t)) {
        this.drop(k);
        return true;
      }
    }
    let heaviest = '';
    let most = 0;
    for (const [o, n] of this.owners) if (n > most) [heaviest, most] = [o, n];
    if (most < 2 || (this.owners.get(owner) ?? 0) >= most) return false;
    for (const [k, s] of this.slots) {
      if (s.owner === heaviest && !s.inflight) {
        this.drop(k);
        return true;
      }
    }
    return false;
  }

  begin(key: string, owner = key): LoginHold | null {
    const t = this.now();
    if (t - this.swept >= SWEEP_EVERY_MS) {
      this.swept = t;
      for (const [k, s] of this.slots) if (!s.inflight && s.reset <= t) this.drop(k);
    }
    let e = this.slots.get(key);
    if (e) {
      this.slots.delete(key);
      this.slots.set(key, e);
      if (e.reset <= t) e.failures = 0;
      if (e.failures + e.inflight >= this.limit) return null;
    } else {
      if (this.slots.size >= this.maxEntries && !this.makeRoom(owner, t)) return null;
      e = { failures: 0, reset: 0, inflight: 0, owner };
      this.slots.set(key, e);
      this.owners.set(owner, (this.owners.get(owner) ?? 0) + 1);
    }
    const slot = e;
    slot.inflight++;
    let open = true;
    const end = () => {
      if (!open) return false;
      open = false;
      slot.inflight--;
      return true;
    };
    return {
      fail: () => {
        if (!end()) return;
        const now = this.now();
        if (slot.reset <= now) {
          slot.failures = 0;
          slot.reset = now + this.windowMs;
        }
        slot.failures++;
      },
      clear: () => {
        if (!end()) return;
        slot.failures = 0;
        if (!slot.inflight && this.slots.get(key) === slot) this.drop(key);
      },
      release: () => void end(),
    };
  }
}

type BackoffState = { failures: number; notBefore: number; updatedAt: number };
export type BackoffAttempt = { waitSec: number; fail?: undefined } | { waitSec: 0; fail(): void; succeed(): void; release(): void };

const BACKOFF_KEY = 'login_backoff_key';

export class LoginBackoff {
  free = 5;
  baseSec = 30;
  capSec = 15 * 60;
  idleSec = 60 * 60;
  db: DB;
  now: () => number;
  inflight = new Map<string, number>();
  secret: Buffer | null = null;
  pruned = 0;

  constructor(db: DB, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.db = db;
    this.now = now;
  }

  key(email: string): string {
    if (!this.secret) {
      if (!getSetting(this.db, BACKOFF_KEY)) {
        run(this.db, 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', BACKOFF_KEY, randomBytes(32).toString('base64url'));
      }
      this.secret = Buffer.from(getSetting(this.db, BACKOFF_KEY)!, 'base64url');
    }
    return createHmac('sha256', this.secret).update(email.trim().toLowerCase()).digest('base64url');
  }

  private state(k: string): { failures: number; notBefore: number } {
    const r = one<BackoffState>(this.db,
      'SELECT failed_count AS failures, not_before AS notBefore, updated_at AS updatedAt FROM login_backoff WHERE email_hash = ?', k);
    const t = this.now();
    if (!r || (r.notBefore <= t && t - r.updatedAt > this.idleSec)) return { failures: 0, notBefore: 0 };
    return { failures: r.failures, notBefore: r.notBefore };
  }

  private record(k: string): void {
    const t = this.now();
    const failures = this.state(k).failures + 1;
    const notBefore = failures >= this.free ? t + Math.min(this.baseSec * 2 ** Math.min(failures - this.free, 30), this.capSec) : 0;
    run(this.db,
      `INSERT INTO login_backoff (email_hash, failed_count, not_before, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(email_hash) DO UPDATE SET failed_count = excluded.failed_count, not_before = excluded.not_before, updated_at = excluded.updated_at`,
      k, failures, notBefore, t);
  }

  prune(): void {
    const t = this.now();
    if (t - this.pruned < SWEEP_EVERY_MS / 1000) return;
    this.pruned = t;
    run(this.db, 'DELETE FROM login_backoff WHERE updated_at < ? AND not_before <= ?', t - this.idleSec, t);
  }

  failures(email: string): { failures: number; notBefore: number } {
    return this.state(this.key(email));
  }

  begin(email: string): BackoffAttempt {
    this.prune();
    const k = this.key(email);
    const t = this.now();
    const s = this.state(k);
    if (s.notBefore > t) return { waitSec: s.notBefore - t };
    const busy = this.inflight.get(k) ?? 0;
    if (busy > 0 && s.failures + busy >= this.free) return { waitSec: 1 };
    this.inflight.set(k, busy + 1);
    let open = true;
    const end = () => {
      if (!open) return false;
      open = false;
      const n = (this.inflight.get(k) ?? 1) - 1;
      if (n > 0) this.inflight.set(k, n);
      else this.inflight.delete(k);
      return true;
    };
    return {
      waitSec: 0,
      fail: () => void (end() && this.record(k)),
      succeed: () => void (end() && this.clear(email)),
      release: () => void end(),
    };
  }

  fail(email: string): void {
    this.record(this.key(email));
  }

  clear(email: string): void {
    run(this.db, 'DELETE FROM login_backoff WHERE email_hash = ?', this.key(email));
  }
}

export class TokenBucket {
  capacity: number;
  perSecond: number;
  now: () => number;
  buckets: Lru<{ tokens: number; at: number }>;

  constructor(capacity: number, perSecond: number, opts: { now?: () => number; maxEntries?: number } = {}) {
    this.capacity = capacity;
    this.perSecond = perSecond;
    this.now = opts.now ?? Date.now;
    this.buckets = new Lru(opts.maxEntries ?? MAX_ENTRIES);
  }

  take(key: string, cost = 1): boolean {
    const t = this.now();
    const full = (this.capacity / this.perSecond) * 1000;
    this.buckets.sweep(t, (v) => t - v.at >= full);
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: t };
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.perSecond);
    b.at = t;
    this.buckets.set(key, b);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  // Tokens available now, without spending any.
  level(key: string): number {
    const b = this.buckets.map.get(key);
    if (!b) return this.capacity;
    return Math.min(this.capacity, b.tokens + ((this.now() - b.at) / 1000) * this.perSecond);
  }
}

export class Semaphore {
  max: number;
  maxQueue: number;
  active = 0;
  queue: (() => void)[] = [];

  constructor(max: number, maxQueue: number) {
    this.max = max;
    this.maxQueue = maxQueue;
  }

  async acquire(): Promise<(() => void) | null> {
    if (this.active >= this.max) {
      if (this.queue.length >= this.maxQueue) return null;
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    };
  }
}

type OpenBody = { sender: string; size: number; stop: () => void };

// Room for the request bodies being read, by size. There's always room for one more: when it runs out,
// the sender with the most open loses their oldest, so whoever opens many and never ends them only
// ever pushes out their own.
export class BodyRoom {
  max: number;
  used = 0;
  open = new Set<OpenBody>();

  constructor(max: number) {
    this.max = max;
  }

  enter(sender: string, size: number, stop: () => void): () => void {
    while (this.open.size && this.used + size > this.max) this.dropOne();
    const body = { sender, size, stop };
    this.open.add(body);
    this.used += size;
    return () => this.leave(body);
  }

  private leave(body: OpenBody): void {
    if (this.open.delete(body)) this.used -= body.size;
  }

  private dropOne(): void {
    const held = new Map<string, number>();
    for (const b of this.open) held.set(b.sender, (held.get(b.sender) ?? 0) + b.size);
    const most = Math.max(...held.values());
    for (const b of this.open) {
      if (held.get(b.sender) !== most) continue;
      this.leave(b);
      b.stop();
      return;
    }
  }
}

// Per-credential API limits (API-SPEC 3.7). Every request spends the default policy by its
// registry cost; writes and searches also spend their own policy. Partitions are per credential,
// so an agent never spends its owner's quota. Sessions keep today's per-user post and search
// buckets as their write and search policies. Counters live in memory, for one process.

export type PolicyName = 'default' | 'write' | 'search' | 'prefix' | 'catchup' | 'catchup-user';
export type Quota = { quota: number; windowSec: number };
export type CredentialClass = 'session' | 'pat' | 'agent' | 'webhook' | 'anonymous';

const POLICY_ORDER: readonly PolicyName[] = ['default', 'write', 'search', 'prefix'];
// A partition that finds its store full of live windows uses its group's overflow window (per owner
// for credentials, per /48 or /24 for anonymous traffic) in the class's own overflow store; if that
// is full too, one fixed window per class and policy. Both have the replaced window's quota.
const RATE_LIMITED = 'Too many requests, slow down';

export const defaultPolicies = (): Record<CredentialClass, Partial<Record<PolicyName, Quota>>> => ({
  session: { default: { quota: 600, windowSec: 60 } },
  pat: { default: { quota: 600, windowSec: 60 }, write: { quota: 120, windowSec: 60 }, search: { quota: 30, windowSec: 60 } },
  agent: { default: { quota: 300, windowSec: 60 }, write: { quota: 60, windowSec: 60 }, search: { quota: 20, windowSec: 60 } },
  webhook: { default: { quota: 60, windowSec: 60 }, write: { quota: 60, windowSec: 60 } },
  // default is per address (IPv6 by /64); prefix is the aggregate per /48 (IPv4 /24).
  anonymous: { default: { quota: 600, windowSec: 60 }, prefix: { quota: 2400, windowSec: 60 } },
});

// The /48 an anonymous IPv6 partition sits in, or the /24 for IPv4.
export function addressPrefix(partition: string): string {
  const ip = partition.replace(/^ip:/, '');
  if (ip.includes(':')) return `${ip.split(':').slice(0, 3).join(':')}::/48`;
  const octets = ip.split('.');
  return octets.length === 4 ? `${octets.slice(0, 3).join('.')}.0/24` : ip;
}

type Win = { used: number; reset: number; group: string };

// Bounded rate windows grouped by owner (credentials) or address prefix (anonymous). Expired
// windows go first. When the store is full of live windows, the group holding the most gives up
// its oldest window, never the newcomer's group and never a group at or under its guaranteed
// share; otherwise admit() says no and the caller uses the group's own overflow window.
export class WindowStore {
  map = new Map<string, Win>();
  max: number;
  minShare: number;
  now: () => number;

  constructor(max: number, minShare: number, now: () => number) {
    this.max = max;
    this.minShare = minShare;
    this.now = now;
  }

  admit(key: string, group: string): boolean {
    const t = this.now();
    const e = this.map.get(key);
    if (e && e.reset > t) return true;
    if (e) this.map.delete(key);
    if (this.map.size < this.max) return true;
    for (const [k, v] of this.map) if (v.reset <= t) this.map.delete(k);
    if (this.map.size < this.max) return true;
    const held = new Map<string, { n: number; oldest: string }>();
    for (const [k, v] of this.map) {
      const h = held.get(v.group);
      if (h) h.n++;
      else held.set(v.group, { n: 1, oldest: k });
    }
    let victim: { n: number; oldest: string } | null = null;
    for (const [g, h] of held) if (g !== group && h.n > this.minShare && (!victim || h.n > victim.n)) victim = h;
    if (!victim) return false;
    this.map.delete(victim.oldest);
    return true;
  }

  set(key: string, w: Win): void {
    this.map.delete(key);
    this.map.set(key, w);
  }
}

// The legacy routes today's post and search buckets covered; registry operations classify themselves.
const LEGACY_WRITES: Record<string, readonly string[]> = {
  POST: ['/channels/:id/threads', '/threads/:id/comments', '/conversations/:id/messages', '/workspaces/:ws/conversations', '/reactions'],
  PATCH: ['/threads/:id', '/comments/:id', '/messages/:id'],
  DELETE: ['/reactions', '/threads/:id', '/comments/:id', '/messages/:id'],
};
const LEGACY_SEARCH = '/workspaces/:ws/search';
// The list reads a native client pages through after an offline gap. For a session or a legacy
// token they spend a per-device catchup window instead of the owner's shared default, so a Mac and
// an iPhone reconciling at once don't throttle each other.
const CATCHUP_READS = new Set(['listMessages', 'listComments', 'listChannelThreads']);
// Devices per owner with a window of their own; further devices share one, and the owner's
// aggregate caps them all, so minting sessions or tokens buys no more catch-up throughput.
const CATCHUP_DEVICES = 4;
const CATCHUP_SHARE = CATCHUP_DEVICES + 2;
// Incoming webhooks and the Twist sync hook have their own per-hook limits, and the inbound mail
// webhook meters itself per address and overall before it reads the body.
const UNMETERED = ['/hooks/', '/sync/twist/hook/'];
const UNMETERED_PATHS = new Set(['/api/v1/inbound/email']);

type Meter = {
  name: PolicyName;
  quota: number;
  windowSec: number;
  cost: number;
  admits(): boolean;
  available(): number;
  resetSec(): number;
  retrySec(): number;
  take(): void;
};

type Report = { cls: CredentialClass; meters: Meter[] };

export class ApiLimits {
  deps: Deps;
  policies = defaultPolicies();
  now: () => number = Date.now;
  // One store per credential class, so one class can't crowd out another, plus the anonymous /48
  // aggregates. Credential windows are keyed by owner (the user or agent), so minting more keys
  // buys no more partitions.
  windows!: Record<CredentialClass, WindowStore>;
  prefixes!: WindowStore;
  overflow!: Record<CredentialClass, WindowStore>;
  fallback = new Map<string, Win>();
  catchups!: WindowStore;
  catchup: Quota = { quota: 1200, windowSec: 60 };
  catchupUser: Quota = { quota: 3600, windowSec: 60 };
  // owner -> device -> when its window lapses
  catchupDevices = new Map<string, Map<string, number>>();

  constructor(deps: Deps) {
    this.deps = deps;
    this.capacity(MAX_ENTRIES);
  }

  capacity(maxEntries: number): void {
    const clock = () => this.now();
    const owner = () => new WindowStore(maxEntries, POLICY_ORDER.length, clock);
    const share = Math.max(1, Math.floor(maxEntries / 64));
    this.windows = { session: owner(), pat: owner(), agent: owner(), webhook: owner(), anonymous: new WindowStore(maxEntries, share, clock) };
    this.prefixes = new WindowStore(maxEntries, share, clock);
    const spill = () => new WindowStore(maxEntries, share, clock);
    this.overflow = { session: spill(), pat: spill(), agent: spill(), webhook: spill(), anonymous: spill() };
    this.catchups = new WindowStore(maxEntries, CATCHUP_SHARE, clock);
    this.catchupDevices = new Map();
    this.fallback = new Map();
  }

  classOf(auth: Auth | null): CredentialClass {
    if (!auth) return 'anonymous';
    const kind = auth.credential.kind;
    if (kind === 'session') return 'session';
    if (kind === 'agk' || (auth.user as { kind?: string }).kind === 'agent') return 'agent';
    if (kind === 'whk') return 'webhook';
    return 'pat';
  }

  // An overflow window is shared, so it charges the route's fixed cost, never a batch's size.
  private window(cls: CredentialClass, name: PolicyName, q: Quota, partition: string, group: string, store: WindowStore, ownCost: number, sharedCost = ownCost): Meter {
    const own = `${name}\n${partition}`;
    const spill = this.overflow[cls];
    const shared = store.admit(own, group) ? null : `${name}\n${group}`;
    const fixed = shared && !spill.admit(shared, group) ? `${cls}\n${name}` : null;
    const cost = shared || fixed ? sharedCost : ownCost;
    const quota = q.quota;
    const read = () => (fixed ? this.fallback.get(fixed) : shared ? spill.map.get(shared) : store.map.get(own));
    const current = (): Win => {
      const t = this.now();
      const e = read();
      return !e || e.reset <= t ? { used: 0, reset: t + q.windowSec * 1000, group } : e;
    };
    const secs = (reset: number) => Math.max(1, Math.ceil((reset - this.now()) / 1000));
    return {
      name, quota, windowSec: q.windowSec, cost,
      admits: () => true,
      available: () => Math.max(0, quota - current().used),
      resetSec: () => secs(current().reset),
      retrySec: () => secs(current().reset),
      take: () => {
        const e = current();
        const next = { used: e.used + cost, reset: e.reset, group };
        if (fixed) this.fallback.set(fixed, next);
        else if (shared) spill.set(shared, next);
        else store.set(own, next);
      },
    };
  }
  private bucket(name: PolicyName, b: TokenBucket, key: string): Meter {
    return {
      name, quota: b.capacity, windowSec: Math.round(b.capacity / b.perSecond), cost: 1,
      admits: () => true,
      available: () => Math.floor(b.level(key)),
      resetSec: () => Math.ceil((b.capacity - b.level(key)) / b.perSecond),
      retrySec: () => Math.max(1, Math.ceil((1 - b.level(key)) / b.perSecond)),
      take: () => void b.take(key),
    };
  }

  // Every policy the credential class has, for RateLimit-Policy.
  policyList(cls: CredentialClass): { name: PolicyName; quota: number; windowSec: number }[] {
    const out: { name: PolicyName; quota: number; windowSec: number }[] = [];
    for (const name of POLICY_ORDER) {
      const q = this.policies[cls][name];
      if (q) out.push({ name, ...q });
      else if (cls === 'session' && (name === 'write' || name === 'search')) {
        const b = this.deps.buckets[name === 'write' ? 'post' : 'search'];
        out.push({ name, quota: b.capacity, windowSec: Math.round(b.capacity / b.perSecond) });
      }
    }
    return out;
  }

  // A window per device (the session or legacy token) for the first few devices, a shared one for
  // the rest, and the owner's aggregate over all of them.
  catchupMeters(cls: CredentialClass, tokenHash: string, owner: string, cost: number): Meter[] {
    const t = this.now();
    let devices = this.catchupDevices.get(owner);
    if (!devices) this.catchupDevices.set(owner, (devices = new Map()));
    for (const [d, lapses] of devices) if (lapses <= t) devices.delete(d);
    const own = devices.has(tokenHash) || devices.size < CATCHUP_DEVICES;
    if (own) devices.set(tokenHash, t + this.catchup.windowSec * 1000);
    if (this.catchupDevices.size > MAX_ENTRIES) {
      for (const [o, d] of this.catchupDevices) if (o !== owner && ![...d.values()].some((lapses) => lapses > t)) this.catchupDevices.delete(o);
    }
    const device = own ? `d:${tokenHash}` : `d:${owner}:shared`;
    return [
      this.window(cls, 'catchup', this.catchup, device, owner, this.catchups, cost),
      this.window(cls, 'catchup-user', this.catchupUser, `o:${owner}`, owner, this.catchups, cost),
    ];
  }

  meters(cls: CredentialClass, partition: string, userId: number | null, kinds: { write: boolean; search: boolean }, cost: number, sharedCost = cost): Meter[] {
    const out: Meter[] = [];
    for (const name of POLICY_ORDER) {
      if (name === 'write' && !kinds.write) continue;
      if (name === 'search' && !kinds.search) continue;
      const q = this.policies[cls][name];
      if (q && name === 'prefix') {
        const prefix = addressPrefix(partition);
        out.push(this.window(cls, name, q, prefix, prefix, this.prefixes, sharedCost));
      } else if (q) {
        const group = cls === 'anonymous' ? addressPrefix(partition) : partition;
        out.push(this.window(cls, name, q, partition, group, this.windows[cls], name === 'default' ? cost : 1, name === 'default' ? sharedCost : 1));
      }
      else if (cls === 'session' && (name === 'write' || name === 'search') && userId != null) {
        out.push(this.bucket(name, this.deps.buckets[name === 'write' ? 'post' : 'search'], String(userId)));
      }
    }
    return out;
  }
}

const limits = new WeakMap<Deps, ApiLimits>();

export function apiLimits(deps: Deps): ApiLimits {
  let l = limits.get(deps);
  if (!l) limits.set(deps, (l = new ApiLimits(deps)));
  return l;
}

const formatPolicy = (ps: { name: string; quota: number; windowSec: number }[]) => ps.map((p) => `"${p.name}";q=${p.quota};w=${p.windowSec}`).join(', ');
// The /48 aggregate is enforced but left out of RateLimit: its count reflects other addresses' traffic.
const formatLimits = (ms: Meter[]) => ms.filter((m) => m.name !== 'prefix').map((m) => `"${m.name}";a=${m.available()};w=${m.resetSec()};c=${m.cost}`).join(', ');

function relativePaths(c: Context, method: string): string[] {
  return matchedRoutes(c)
    .filter((r) => r.method === method)
    .map((r) => (r.basePath === '/' ? r.path : r.path.slice(r.basePath.length) || '/'));
}

// Far above any batch a route accepts (200 ids are a few KB), so a body past it is padding.
const BATCH_BODY_LIMIT = 64 * 1024;

// The route's cost, or for a signed-in caller a batch's by its size, counted up to the route's
// maximum. Nothing is read before the credential is known, and a body past the limit is charged
// the maximum without being parsed. Hono keeps the body it reads for the handler; one that doesn't
// parse costs the fixed cost and gets its 400 there.
async function costOf(c: Context, entry: ReturnType<typeof registryEntry>, signedIn: boolean): Promise<number> {
  const fixed = entry?.spec.cost ?? 1;
  const per = entry?.spec.costPer;
  if (!per || !signedIn) return fixed;
  const most = Math.ceil(per.max / per.items);
  if (Number(c.req.header('content-length') ?? 0) > BATCH_BODY_LIMIT) return most;
  const text = await c.req.text();
  if (text.length > BATCH_BODY_LIMIT) return most;
  let list: unknown;
  try {
    list = (JSON.parse(text) as Record<string, unknown> | null)?.[per.field];
  } catch {
    return fixed;
  }
  return Array.isArray(list) ? batchCost(per, list.length) : fixed;
}

function setHeaders(c: Context, headers: Record<string, string>): void {
  try {
    for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v);
  } catch {
    c.res = new Response(c.res.body, c.res);
    for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v);
  }
}

// Two middlewares around authMiddleware: report runs first and stamps the headers on whatever
// response comes back (a 401 from auth included); enforce runs once the credential is known.
export function rateLimits(deps: Deps, api: Api): { report: MiddlewareHandler<Env>; enforce: MiddlewareHandler<Env> } {
  const l = apiLimits(deps);
  const reports = new WeakMap<Context, Report>();

  const charge = async (c: Context<Env>): Promise<{ report: Report; refused?: Meter[] } | null> => {
    const pathname = new URL(c.req.url).pathname;
    if (UNMETERED_PATHS.has(pathname) || UNMETERED.some((p) => pathname.includes(p))) return null;
    const auth = c.get('auth') ?? null;
    const cls = l.classOf(auth);
    const partition = auth ? `u:${auth.user.id}` : `ip:${clientKey(c, deps.config)}`;
    const entry = registryEntry(c, api);
    // Hono routes HEAD to the GET handler, so it's classified as that GET.
    const method = c.req.method === 'HEAD' ? 'GET' : c.req.method;
    const paths = entry ? [] : relativePaths(c, method);
    const kinds = entry
      // A session's state writes (read, unread, done, archive, mute) never spend its posting bucket.
      ? { write: entry.operation.mutating && !(cls === 'session' && entry.spec.tags?.includes('state')), search: entry.spec.tags?.includes('search') ?? false }
      : { write: paths.some((p) => LEGACY_WRITES[method]?.includes(p)), search: method === 'GET' && paths.includes(LEGACY_SEARCH) };
    const catchup = !!entry && method === 'GET' && !!auth && !isScoped(auth.credential) && CATCHUP_READS.has(entry.spec.operationId);
    const cost = await costOf(c, entry, !!auth);
    const meters = catchup
      ? l.catchupMeters(cls, auth!.credential.tokenHash, partition, cost)
      : l.meters(cls, partition, auth?.user.id ?? null, kinds, cost, entry?.spec.cost ?? 1);
    const report = { cls, meters };
    reports.set(c, report);
    const refused = meters.filter((m) => !m.admits() || m.available() < m.cost);
    if (refused.length) return { report, refused };
    for (const m of meters) m.take();
    return { report };
  };

  const report: MiddlewareHandler<Env> = async (c, next) => {
    await next();
    let r = reports.get(c);
    if (!r) {
      // Refused before a credential was known (a bad token, a missing CSRF header): metered by address.
      r = (await charge(c))?.report;
    }
    if (!r || !r.meters.length) return;
    const policies = l.policyList(r.cls);
    if (r.meters.some((m) => m.name === 'catchup')) policies.push({ name: 'catchup', ...l.catchup }, { name: 'catchup-user', ...l.catchupUser });
    setHeaders(c, { 'ratelimit-policy': formatPolicy(policies), ratelimit: formatLimits(r.meters) });
  };

  const enforce: MiddlewareHandler<Env> = async (c, next) => {
    const result = await charge(c);
    if (!result?.refused) return next();
    const first = result.refused[0]!;
    const retry = String(Math.max(...result.refused.map((m) => m.retrySec())));
    c.header('retry-after', retry);
    if (!registryEntry(c, api)) return c.json(errorBody('rate_limited', RATE_LIMITED), 429);
    const p = problem('rate-limited', {
      detail: `The "${first.name}" rate limit is used up; retry in ${retry} s`,
      headers: { 'retry-after': retry },
      extra: { policy: first.name },
      legacy: { status: 429, code: 'rate_limited', message: RATE_LIMITED },
    });
    return renderProblem(c, p, c.get('apiVersion') ?? CURRENT_VERSION, c.get('requestId') ?? newRequestId());
  };

  return { report, enforce };
}
