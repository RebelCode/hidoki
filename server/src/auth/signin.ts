import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import type { Config } from '../config.ts';

// Sign in with Google and Apple: OpenID Connect authorization code flow. The ID token comes back
// from the provider's token endpoint and is checked anyway: signature against the provider's
// published keys, issuer, audience, expiry and the nonce this server picked for the attempt.

export type ProviderId = 'google' | 'apple';
export const PROVIDERS: readonly ProviderId[] = ['google', 'apple'];
export const PROVIDER_NAMES: Record<ProviderId, string> = { google: 'Google', apple: 'Apple' };

type Endpoints = { authorize: string; token: string; jwks: string; issuers: readonly string[] };

const ENDPOINTS: Record<ProviderId, Endpoints> = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
  },
  apple: {
    authorize: 'https://appleid.apple.com/auth/authorize',
    token: 'https://appleid.apple.com/auth/token',
    jwks: 'https://appleid.apple.com/auth/keys',
    issuers: ['https://appleid.apple.com'],
  },
};

// Tests swap fetch for a stub, so nothing here reaches the network.
export const signInRuntime = {
  fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init),
};

export function enabledProviders(config: Pick<Config, 'signIn'>): ProviderId[] {
  return PROVIDERS.filter((p) => config.signIn[p] !== null);
}

export const isProvider = (value: string): value is ProviderId => (PROVIDERS as readonly string[]).includes(value);

export const redirectUri = (config: Pick<Config, 'publicUrl'>, provider: ProviderId) => `${config.publicUrl}/api/v1/auth/oauth/${provider}/callback`;

export const randomValue = () => randomBytes(32).toString('base64url');
const challengeFor = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

// Apple lists no code challenge methods in its discovery document, so its flow relies on state,
// nonce and the signed client secret; Google gets PKCE as well.
const usesPkce = (provider: ProviderId) => provider === 'google';

export function authorizeUrl(config: Pick<Config, 'publicUrl' | 'signIn'>, provider: ProviderId, a: { state: string; nonce: string; verifier: string }): string {
  const settings = config.signIn[provider]!;
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: settings.clientId,
    redirect_uri: redirectUri(config, provider),
    state: a.state,
    nonce: a.nonce,
  });
  if (provider === 'google') {
    q.set('scope', 'openid email profile');
    q.set('prompt', 'select_account');
  } else {
    // Asking for the name or email makes Apple post the answer back as a form.
    q.set('scope', 'name email');
    q.set('response_mode', 'form_post');
  }
  if (usesPkce(provider)) {
    q.set('code_challenge', challengeFor(a.verifier));
    q.set('code_challenge_method', 'S256');
  }
  return `${ENDPOINTS[provider].authorize}?${q}`;
}

const b64json = (part: string): any => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

// Apple's client secret is a short-lived JWT signed with the operator's Sign in with Apple key.
export function appleClientSecret(settings: NonNullable<Config['signIn']['apple']>, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64({ alg: 'ES256', kid: settings.keyId, typ: 'JWT' });
  const body = b64({ iss: settings.teamId, iat: nowSec, exp: nowSec + 300, aud: 'https://appleid.apple.com', sub: settings.clientId });
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key: createPrivateKey(settings.privateKey), dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${sig.toString('base64url')}`;
}

export class SignInError extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const TIMEOUT_MS = 10_000;

export async function exchangeCode(config: Pick<Config, 'publicUrl' | 'signIn'>, provider: ProviderId, code: string, verifier: string): Promise<string> {
  const settings = config.signIn[provider]!;
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(config, provider), client_id: settings.clientId });
  form.set('client_secret', provider === 'apple' ? appleClientSecret(config.signIn.apple!) : config.signIn.google!.clientSecret);
  if (usesPkce(provider)) form.set('code_verifier', verifier);
  const res = await signInRuntime.fetch(ENDPOINTS[provider].token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    // A redirect would carry the code and the client secret somewhere else.
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new SignInError(`token endpoint answered ${res.status}`);
  const body = await res.json().catch(() => null) as { id_token?: unknown } | null;
  if (typeof body?.id_token !== 'string') throw new SignInError('no id_token in the token response');
  return body.id_token;
}

type Jwk = { kid?: string; kty?: string; use?: string; alg?: string; n?: string; e?: string };
type KeySet = { keys: Map<string, KeyObject>; expires: number; fetchedAt: number };

const MIN_TTL = 5 * 60_000;
const MAX_TTL = 24 * 3600_000;
const DEFAULT_TTL = 3600_000;
// A token signed with a key we haven't seen refetches the set, at most this often.
const REFETCH_GAP = 60_000;

// How long a key set may be kept, from its Cache-Control: max-age (s-maxage is for shared caches),
// the shortest time for no-store or no-cache, and an hour when the header says nothing.
export function keySetTtl(header: string | null): number {
  const directives = new Map<string, string>();
  for (const part of (header ?? '').split(',')) {
    const [name = '', value = ''] = part.split('=');
    if (name.trim()) directives.set(name.trim().toLowerCase(), value.trim().replace(/^"(.*)"$/, '$1'));
  }
  if (directives.has('no-store') || directives.has('no-cache')) return MIN_TTL;
  const maxAge = directives.get('max-age');
  if (maxAge === undefined || !/^\d+$/.test(maxAge)) return DEFAULT_TTL;
  return Math.min(MAX_TTL, Math.max(MIN_TTL, Number(maxAge) * 1000));
}

// The providers' signing keys, kept for as long as their Cache-Control allows (5 minutes to a day).
// One fetch per key set at a time, so a slow older answer can't land after a newer one.
export class JwksCache {
  private sets = new Map<string, KeySet>();
  private loading = new Map<string, Promise<KeySet>>();
  now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  clear() {
    this.sets.clear();
    this.loading.clear();
  }

  private load(url: string): Promise<KeySet> {
    let pending = this.loading.get(url);
    if (!pending) {
      pending = this.fetchSet(url).finally(() => this.loading.delete(url));
      this.loading.set(url, pending);
    }
    return pending;
  }

  private async fetchSet(url: string): Promise<KeySet> {
    // A redirect would let another host hand us the signing keys.
    const res = await signInRuntime.fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new SignInError(`JWKS answered ${res.status}`);
    const body = await res.json().catch(() => null) as { keys?: Jwk[] } | null;
    const keys = new Map<string, KeyObject>();
    for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
      if (!jwk.kid || jwk.kty !== 'RSA' || (jwk.use && jwk.use !== 'sig') || (jwk.alg && jwk.alg !== 'RS256')) continue;
      try {
        keys.set(jwk.kid, createPublicKey({ key: { kty: 'RSA', n: jwk.n!, e: jwk.e! }, format: 'jwk' }));
      } catch {}
    }
    const ttl = keySetTtl(res.headers.get('cache-control'));
    const t = this.now();
    const set = { keys, expires: t + ttl, fetchedAt: t };
    this.sets.set(url, set);
    return set;
  }

  async key(url: string, kid: string): Promise<KeyObject | undefined> {
    let set = this.sets.get(url);
    if (!set || set.expires <= this.now()) set = await this.load(url);
    const found = set.keys.get(kid);
    if (found || this.now() - set.fetchedAt < REFETCH_GAP) return found;
    return (await this.load(url)).keys.get(kid);
  }
}

export const jwks = new JwksCache();

// hd is the Google Workspace domain the account belongs to; null for consumer Google accounts and Apple.
export type Identity = { subject: string; email: string; emailVerified: boolean; name: string | null; hd: string | null };

const SKEW = 60;
// Google's and Apple's ID tokens are one to two KB; anything far bigger is refused before decoding.
const MAX_ID_TOKEN = 16 * 1024;

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function verifyIdToken(config: Pick<Config, 'signIn'>, provider: ProviderId, token: string, nonce: string, nowSec = Math.floor(Date.now() / 1000)): Promise<Identity> {
  if (token.length > MAX_ID_TOKEN) throw new SignInError('id_token too large');
  const parts = token.split('.');
  if (parts.length !== 3) throw new SignInError('malformed id_token');
  let header: { alg?: string; kid?: string; crit?: unknown };
  let claims: Record<string, unknown>;
  try {
    header = b64json(parts[0]!);
    claims = b64json(parts[1]!);
  } catch {
    throw new SignInError('malformed id_token');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new SignInError('unexpected id_token algorithm');
  // No header extensions are understood here, so any marked critical refuses the token (RFC 7515 4.1.11).
  if (header.crit !== undefined) throw new SignInError('unsupported critical header');
  const key = await jwks.key(ENDPOINTS[provider].jwks, header.kid);
  if (!key) throw new SignInError('id_token signed with an unknown key');
  if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, 'base64url'))) throw new SignInError('bad id_token signature');

  const clientId = config.signIn[provider]!.clientId;
  if (typeof claims.iss !== 'string' || !ENDPOINTS[provider].issuers.includes(claims.iss)) throw new SignInError('wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new SignInError('wrong audience');
  if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) throw new SignInError('wrong authorized party');
  if (typeof claims.exp !== 'number' || claims.exp + SKEW <= nowSec) throw new SignInError('id_token expired');
  if (typeof claims.iat === 'number' && claims.iat - SKEW > nowSec) throw new SignInError('id_token issued in the future');
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW > nowSec) throw new SignInError('id_token not valid yet');
  if (typeof claims.nonce !== 'string' || !sameText(claims.nonce, nonce)) throw new SignInError('wrong nonce');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new SignInError('no subject');
  if (typeof claims.email !== 'string' || !claims.email.includes('@')) throw new SignInError('no email');
  // Apple sends email_verified as the string "true".
  const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null;
  const hd = provider === 'google' && typeof claims.hd === 'string' ? claims.hd.toLowerCase() : null;
  return { subject: claims.sub, email: claims.email.trim(), emailVerified, name, hd };
}
