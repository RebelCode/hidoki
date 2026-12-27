import { getConnInfo } from '@hono/node-server/conninfo';
import { BlockList, isIP } from 'node:net';
import type { Context, Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import type { z } from 'zod';
import type { Boundary } from './api/boundary.ts';
import type { Delegation, Operation } from './api/boundary.ts';
import type { Credential } from './auth/credentials.ts';
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE } from './auth/sessions.ts';
import type { Billing } from './billing/service.ts';
import type { Config } from './config.ts';
import type { DB } from './db/db.ts';
import type { UserRow } from './db/rows.ts';
import { badRequest, notFound, unauthorized } from './errors.ts';
import type { Mailer } from './mailer.ts';
import type { LoginBackoff, LoginLimiter, RateLimiter, Semaphore, TokenBucket } from './ratelimit.ts';
import type { Events } from './realtime/events.ts';
import type { Hub } from './realtime/hub.ts';

// via stays 'api_token' for every non-session credential, so routes that predate scoped
// credentials keep their session/token split; credential carries the kind, scopes and pins.
export type Auth = { user: UserRow; via: 'session' | 'api_token'; tokenHash: string; cookie: boolean; credential: Credential };

export type Env = { Variables: { auth: Auth | null; requestId: string; apiVersion: string; operation: Operation | undefined; delegation: Delegation | undefined } };

export type Deps = {
  db: DB;
  config: Config;
  hub: Hub;
  mailer: Mailer;
  events: Events;
  limiter: RateLimiter;
  login: { pair: LoginLimiter; ip: LoginLimiter; backoff: LoginBackoff };
  buckets: { post: TokenBucket; search: TokenBucket; upload: TokenBucket };
  uploadSlots: Semaphore;
  boundary: Boundary;
  billing: Billing | null;
};

export type Api = Hono<Env>;
export type RouteModule = (api: Api, deps: Deps) => void;

export function requireAuth(c: Context<Env>): Auth {
  const auth = c.get('auth');
  if (!auth) throw unauthorized();
  return auth;
}

export function requireUser(c: Context<Env>): UserRow {
  return requireAuth(c).user;
}

export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let body: unknown;
  try {
    const text = await c.req.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    throw badRequest('Request body must be valid JSON', 'invalid_json');
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw badRequest(`${where}${issue?.message ?? 'Invalid request'}`, 'validation_error');
  }
  return parsed.data;
}

export function idParam(c: Context, name = 'id'): number {
  const id = Number(c.req.param(name));
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound();
  return id;
}

const blockList = (ranges: string[]) => {
  const list = new BlockList();
  for (const r of ranges) {
    const [net, bits] = r.split('/');
    const family = isIP(net!) === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) list.addAddress(net!, family);
    else list.addSubnet(net!, Number(bits), family);
  }
  return list;
};

const CLOUDFLARE_PEERS = blockList(['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22', '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']);

const trusted = new WeakMap<string[], BlockList>();
const trustedPeers = (ranges: string[]) => {
  let list = trusted.get(ranges);
  if (!list) trusted.set(ranges, (list = blockList(ranges)));
  return list;
};

export function canonicalIp(raw: string | undefined): string | null {
  const ip = raw?.trim().replace(/%.*$/, '');
  if (!ip || !isIP(ip)) return null;
  if (isIP(ip) === 4) return ip;
  const v6 = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (!mapped) return v6;
  const n = (parseInt(mapped[1]!, 16) << 16 >>> 0) + parseInt(mapped[2]!, 16);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

const inList = (list: BlockList, ip: string) => list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

export function clientIp(c: Context, config: Pick<Config, 'trustProxy' | 'trustedProxies'>): string {
  let peer: string | null = null;
  try {
    peer = canonicalIp(getConnInfo(c).remote.address);
  } catch {}
  if (!peer) return 'unknown';
  const { trustProxy } = config;
  if (!trustProxy || !(inList(trustedPeers(config.trustedProxies), peer) || (trustProxy === 'cloudflare' && inList(CLOUDFLARE_PEERS, peer)))) return peer;
  if (trustProxy === 'cloudflare') return canonicalIp(c.req.header('cf-connecting-ip')) ?? peer;
  const hops = (c.req.header('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return (hops.length >= trustProxy && canonicalIp(hops[hops.length - trustProxy])) || peer;
}

export function rateKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}::/64`;
}

export const clientKey = (c: Context, config: Pick<Config, 'trustProxy' | 'trustedProxies'>): string => rateKey(clientIp(c, config));

export function setSessionCookie(c: Context, config: Config, token: string, maxAge = config.sessionLifetime): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: config.publicUrl.startsWith('https:'),
    path: '/',
    maxAge,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  deleteCookie(c, LEGACY_SESSION_COOKIE, { path: '/' }); // compat: a pre-rename cookie must not outlive sign-out
}

export const ok = { ok: true } as const;
