import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { hashToken } from '../auth/crypto.ts';
import { appleClientSecret, jwks, JwksCache, keySetTtl, signInRuntime } from '../auth/signin.ts';
import { loadConfig, parseSignIn, type Config } from '../config.ts';
import { all, now, one, run } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { mayLinkByEmail, sitePath } from './signin.ts';

type T = ReturnType<typeof makeTestApp>;

const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const APPLE_JWKS = 'https://appleid.apple.com/auth/keys';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const APPLE_TOKEN = 'https://appleid.apple.com/auth/token';

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const applePem = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const signIn: Config['signIn'] = {
  google: { clientId: 'google-client.apps.example', clientSecret: 'google-client-pass-for-tests' },
  apple: { clientId: 'com.example.hidoki.web', teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: applePem },
};

// A stand-in for both providers: their key sets and token endpoints. Anything else is a test bug,
// and nothing goes to the network.
class FakeProviders {
  keys = { google: rsa(), apple: rsa() };
  kids = { google: 'g1', apple: 'a1' };
  jwksFetches = 0;
  tokenRequests: { url: string; form: URLSearchParams }[] = [];
  // What the next token request returns, from the code it carries.
  tokens = new Map<string, string>();

  jwk(provider: 'google' | 'apple') {
    return { ...this.keys[provider].publicKey.export({ format: 'jwk' }), kid: this.kids[provider], use: 'sig', alg: 'RS256' };
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === GOOGLE_JWKS || url === APPLE_JWKS) {
      this.jwksFetches++;
      return Response.json({ keys: [this.jwk(url === GOOGLE_JWKS ? 'google' : 'apple')] }, { headers: { 'cache-control': 'public, max-age=3600' } });
    }
    if (url === GOOGLE_TOKEN || url === APPLE_TOKEN) {
      const form = new URLSearchParams(String(init?.body));
      this.tokenRequests.push({ url, form });
      const idToken = this.tokens.get(form.get('code') ?? '');
      return idToken ? Response.json({ access_token: 'unused', id_token: idToken }) : Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    throw new Error(`no network in tests: ${url}`);
  };
}

let fake: FakeProviders;
const realFetch = signInRuntime.fetch;
beforeEach(() => {
  fake = new FakeProviders();
  signInRuntime.fetch = fake.fetch;
  jwks.clear();
});
afterEach(() => {
  signInRuntime.fetch = realFetch;
});

const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims: object, key: KeyObject, header: object = { alg: 'RS256', kid: 'g1' }) {
  const body = `${enc(header)}.${enc(claims)}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

const ISS = { google: 'https://accounts.google.com', apple: 'https://appleid.apple.com' };

function idToken(provider: 'google' | 'apple', nonce: string, claims: Record<string, unknown> = {}, opts: { key?: KeyObject; header?: object } = {}) {
  const t = Math.floor(Date.now() / 1000);
  return jwt({
    iss: ISS[provider], aud: signIn[provider]!.clientId, sub: 'sub-1', email: 'admin@example.com', email_verified: provider === 'apple' ? 'true' : true,
    iat: t, exp: t + 600, nonce, ...(provider === 'google' ? { name: 'Ada From Google' } : {}), ...claims,
  }, opts.key ?? fake.keys[provider].privateKey, opts.header ?? { alg: 'RS256', kid: fake.kids[provider] });
}

// A browser: its own cookies, sent the way a browser would.
class Browser {
  jar = new Map<string, { value: string; path: string }>();
  t: T;
  constructor(t: T) {
    this.t = t;
  }

  cookieFor(url: string) {
    const path = new URL(url, 'http://localhost').pathname;
    return [...this.jar].filter(([, c]) => path.startsWith(c.path)).map(([k, c]) => `${k}=${c.value}`).join('; ');
  }

  async request(method: string, url: string, init: { body?: unknown; form?: URLSearchParams; csrf?: boolean } = {}) {
    const headers: Record<string, string> = {};
    const cookie = this.cookieFor(url);
    if (cookie) headers.cookie = cookie;
    if (init.csrf !== false) headers['x-requested-with'] = 'hidoki';
    let body: string | undefined;
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.body);
    } else if (init.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = init.form.toString();
    }
    const res = await this.t.app.request(url, { method, headers, body });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';').map((s) => s.trim());
      const [name, ...rest] = pair!.split('=');
      const value = rest.join('=');
      const path = attrs.find((a) => a.toLowerCase().startsWith('path='))?.slice(5) ?? '/';
      if (!value || attrs.some((a) => /^max-age=0$/i.test(a))) this.jar.delete(name!);
      else this.jar.set(name!, { value, path });
    }
    return res;
  }

  async start(provider: 'google' | 'apple', body: object = {}) {
    const res = await this.request('POST', `/api/v1/auth/oauth/${provider}/start`, { body });
    assert.equal(res.status, 200, await res.clone().text());
    const url = new URL(((await res.json()) as { url: string }).url);
    return { url, state: url.searchParams.get('state')!, nonce: url.searchParams.get('nonce')! };
  }

  // The provider sends the browser back with a code that redeems for this ID token.
  async finish(provider: 'google' | 'apple', state: string, token: string, extra: Record<string, string> = {}) {
    const code = 'code-' + Math.random().toString(36).slice(2);
    fake.tokens.set(code, token);
    const q = new URLSearchParams({ code, state, ...extra });
    const res = await this.request('GET', `/api/v1/auth/oauth/${provider}/callback?${q}`, { csrf: false });
    assert.equal(res.status, 303);
    return res.headers.get('location')!;
  }

  async me() {
    return (await this.request('GET', '/api/v1/me/sessions')).status;
  }
}

function app(overrides: Partial<Config> = {}) {
  return makeTestApp({ signIn, ...overrides });
}

const sessions = (t: T, userId: number) => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM sessions WHERE user_id = ?', userId)!.n;
const logins = (t: T) => all<{ user_id: number; provider: string; subject: string; email: string }>(t.db, 'SELECT user_id, provider, subject, email FROM user_logins ORDER BY id').map((r) => ({ ...r }));
const userCount = (t: T) => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM users')!.n;

test('sign-in is off until the operator sets every variable a provider needs', async () => {
  assert.deepEqual(loadConfig({}).signIn, { google: null, apple: null });
  assert.throws(() => parseSignIn({ HIDOKI_GOOGLE_CLIENT_ID: 'x' }), /HIDOKI_GOOGLE_CLIENT_SECRET/);
  assert.throws(() => parseSignIn({ HIDOKI_APPLE_CLIENT_ID: 'a', HIDOKI_APPLE_TEAM_ID: 'b', HIDOKI_APPLE_KEY_ID: 'c', HIDOKI_APPLE_PRIVATE_KEY: 'not a key' }), /HIDOKI_APPLE_PRIVATE_KEY/);
  const escaped = parseSignIn({ HIDOKI_APPLE_CLIENT_ID: 'a', HIDOKI_APPLE_TEAM_ID: 'b', HIDOKI_APPLE_KEY_ID: 'c', HIDOKI_APPLE_PRIVATE_KEY: applePem.replace(/\n/g, '\\n') });
  assert.equal(escaped.apple?.privateKey, applePem);

  const t = makeTestApp();
  try {
    await setupAdmin(t);
    const status = await (await t.app.request('/api/v1/setup-status')).json() as { signInProviders?: string[] };
    assert.equal(status.signInProviders, undefined);
    const res = await new Browser(t).request('POST', '/api/v1/auth/oauth/google/start', { body: {} });
    assert.equal(res.status, 404);
  } finally {
    t.cleanup();
  }
});

test('setup-status names the providers that are on, and none before setup', async () => {
  const t = app();
  try {
    const before = await (await t.app.request('/api/v1/setup-status')).json() as { signInProviders?: string[] };
    assert.equal(before.signInProviders, undefined);
    assert.equal((await new Browser(t).request('POST', '/api/v1/auth/oauth/google/start', { body: {} })).status, 403);
    await setupAdmin(t);
    const after = await (await t.app.request('/api/v1/setup-status')).json() as { signInProviders: string[] };
    assert.deepEqual(after.signInProviders, ['google', 'apple']);
  } finally {
    t.cleanup();
  }
});

test('Google: PKCE and state go out, a verified primary email links the account and signs in', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    const b = new Browser(t);
    const { url, state, nonce } = await b.start('google', { next: '/w/1/inbox' });
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(url.searchParams.get('client_id'), signIn.google!.clientId);
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:8080/api/v1/auth/oauth/google/callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('scope')!, /openid/);
    assert.ok(state.length >= 32 && nonce.length >= 32);
    const challenge = url.searchParams.get('code_challenge')!;
    assert.equal(b.jar.get('hidoki_signin')?.path, '/api/v1/auth/oauth');

    const before = sessions(t, user.id);
    const to = await b.finish('google', state, idToken('google', nonce, { hd: 'example.com' }));
    assert.equal(to, '/w/1/inbox');
    const sent = fake.tokenRequests.at(-1)!.form;
    assert.equal(createHash('sha256').update(sent.get('code_verifier')!).digest('base64url'), challenge, 'the verifier matches the challenge');
    assert.equal(sent.get('client_secret'), signIn.google!.clientSecret);
    assert.equal(sessions(t, user.id), before + 1);
    assert.equal(await b.me(), 200);
    assert.deepEqual(logins(t), [{ user_id: user.id, provider: 'google', subject: 'sub-1', email: 'admin@example.com' }]);
    const audit = all<{ actor_user_id: number; target_id: number }>(t.db, "SELECT actor_user_id, target_id FROM audit_log WHERE operation_id = 'signIn'");
    assert.deepEqual({ ...audit.at(-1) }, { actor_user_id: user.id, target_id: user.id });
    assert.ok(!b.jar.has('hidoki_signin'), 'the attempt cookie is cleared');

    // The saved login holds even after the Google account's email changes.
    const again = new Browser(t);
    const second = await again.start('google');
    assert.equal(await again.finish('google', second.state, idToken('google', second.nonce, { email: 'ada@elsewhere.example' })), '/');
    assert.equal(await again.me(), 200);
    assert.equal(fake.jwksFetches, 1, 'the key set is cached');
  } finally {
    t.cleanup();
  }
});

test('an unverified email never links an account or creates one', async () => {
  const t = app({ allowSignup: true });
  try {
    const { user } = await setupAdmin(t);
    const users = userCount(t);
    for (const email of ['admin@example.com', 'new@example.com']) {
      const b = new Browser(t);
      const { state, nonce } = await b.start('google');
      const to = await b.finish('google', state, idToken('google', nonce, { email, email_verified: false }));
      assert.equal(to, '/login?signin_error=email_unverified&provider=google');
      assert.equal(await b.me(), 401);
    }
    assert.equal(userCount(t), users);
    assert.deepEqual(logins(t), []);
    assert.equal(sessions(t, user.id), 1);
  } finally {
    t.cleanup();
  }
});

test('a confirmed extra email links; one still waiting for confirmation does not', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    run(t.db, 'INSERT INTO user_emails (user_id, email, added_at) VALUES (?, ?, ?)', user.id, 'ada@home.example', now());
    run(t.db, 'INSERT INTO email_additions (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken('pending'), user.id, 'ada@work.example', now());
    const b = new Browser(t);
    const one1 = await b.start('google');
    assert.equal(await b.finish('google', one1.state, idToken('google', one1.nonce, { sub: 'unconfirmed', email: 'ada@work.example' })), '/login?signin_error=signup_disabled&provider=google');
    assert.equal(await b.me(), 401);
    const one2 = await b.start('google');
    assert.equal(await b.finish('google', one2.state, idToken('google', one2.nonce, { sub: 'confirmed', email: 'ADA@home.example', hd: 'home.example' })), '/');
    assert.equal(await b.me(), 200);
    assert.deepEqual(logins(t).map((l) => [l.user_id, l.subject]), [[user.id, 'confirmed']]);
  } finally {
    t.cleanup();
  }
});

test('closed sign-up creates nothing; open sign-up creates a passwordless account', async () => {
  const closed = app();
  try {
    await setupAdmin(closed);
    const users = userCount(closed);
    const b = new Browser(closed);
    const { state, nonce } = await b.start('google', { from: '/signup' });
    assert.equal(await b.finish('google', state, idToken('google', nonce, { email: 'new@example.com' })), '/signup?signin_error=signup_disabled&provider=google');
    assert.equal(userCount(closed), users);
  } finally {
    closed.cleanup();
  }
  const open = app({ allowSignup: true });
  try {
    await setupAdmin(open);
    const b = new Browser(open);
    const { state, nonce } = await b.start('google', { from: '/signup' });
    assert.equal(await b.finish('google', state, idToken('google', nonce, { email: 'new@example.com' })), '/new-workspace');
    const created = one<{ name: string; password_hash: string | null; pending: number }>(open.db, "SELECT name, password_hash, pending FROM users WHERE email = 'new@example.com'")!;
    assert.deepEqual({ ...created }, { name: 'Ada From Google', password_hash: null, pending: 0 });
    assert.equal(await b.me(), 200);
  } finally {
    open.cleanup();
  }
});

test('an invite to the verified email creates the account even with sign-up closed; another email does not', async () => {
  const t = app();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const inv = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'Jordan@example.com', role: 'USER' });
    assert.equal(inv.status, 201);
    const token = (inv.json.link as string).split('/invite/')[1]!;
    const users = userCount(t);

    const wrong = new Browser(t);
    const w = await wrong.start('google', { invite: token, from: `/invite/${token}` });
    assert.equal(await wrong.finish('google', w.state, idToken('google', w.nonce, { sub: 'other', email: 'someone@example.com' })),
      `/invite/${token}?signin_error=invite_email_mismatch&provider=google`);
    assert.equal(userCount(t), users);

    const b = new Browser(t);
    const r = await b.start('google', { invite: token, from: `/invite/${token}` });
    assert.equal(await b.finish('google', r.state, idToken('google', r.nonce, { sub: 'jordan', email: 'jordan@example.com' })), `/invite/${token}`);
    assert.equal(userCount(t), users + 1);
    const accept = await b.request('POST', `/api/v1/invites/${token}/accept`, { body: {} });
    assert.equal(accept.status, 200, await accept.clone().text());
  } finally {
    t.cleanup();
  }
});

test('a bad ID token signs no one in: signature, algorithm, issuer, audience, expiry and nonce', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    const t0 = Math.floor(Date.now() / 1000);
    const stranger = rsa();
    const cases: [string, (nonce: string) => string][] = [
      ['signed with another key', (n) => idToken('google', n, {}, { key: stranger.privateKey })],
      ['unknown key id', (n) => idToken('google', n, {}, { header: { alg: 'RS256', kid: 'nope' } })],
      ['alg none', (n) => `${enc({ alg: 'none', kid: 'g1' })}.${enc({ iss: ISS.google, aud: signIn.google!.clientId, sub: 's', email: 'admin@example.com', email_verified: true, exp: t0 + 600, nonce: n })}.`],
      ['HS256', (n) => idToken('google', n, {}, { header: { alg: 'HS256', kid: 'g1' } })],
      ['wrong issuer', (n) => idToken('google', n, { iss: 'https://evil.example' })],
      ["Apple's issuer on a Google token", (n) => idToken('google', n, { iss: ISS.apple })],
      ['wrong audience', (n) => idToken('google', n, { aud: 'someone-else' })],
      ['extra audience without azp', (n) => idToken('google', n, { aud: [signIn.google!.clientId, 'other'] })],
      ['expired', (n) => idToken('google', n, { exp: t0 - 120 })],
      ['issued in the future', (n) => idToken('google', n, { iat: t0 + 3600 })],
      ['wrong nonce', () => idToken('google', 'not-the-nonce')],
      ['no nonce', () => idToken('google', '', { nonce: undefined })],
    ];
    for (const [label, make] of cases) {
      const b = new Browser(t);
      const { state, nonce } = await b.start('google');
      assert.equal(await b.finish('google', state, make(nonce)), '/login?signin_error=failed&provider=google', label);
      assert.equal(await b.me(), 401, label);
    }
    assert.deepEqual(logins(t), []);
    assert.equal(sessions(t, user.id), 1);
  } finally {
    t.cleanup();
  }
});

test('a callback needs the browser that started it, and works once', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    const started = new Browser(t);
    const { state, nonce } = await started.start('google');
    const token = idToken('google', nonce);
    // Login CSRF: the attacker's callback link opened in someone else's browser.
    const victim = new Browser(t);
    assert.equal(await victim.finish('google', state, token), '/login?signin_error=failed&provider=google');
    assert.equal(await victim.me(), 401);
    // The attempt was spent, so its own browser can't reuse it either.
    assert.equal(await started.finish('google', state, token), '/login?signin_error=failed&provider=google');
    // A state from one provider doesn't finish another.
    const g = await started.start('google');
    assert.equal(await started.finish('apple', g.state, idToken('apple', g.nonce)), '/login?signin_error=failed&provider=apple');
    // The provider reported a problem.
    const c = await started.start('google');
    const res = await started.request('GET', `/api/v1/auth/oauth/google/callback?${new URLSearchParams({ state: c.state, error: 'access_denied' })}`);
    assert.equal(res.headers.get('location'), '/login?signin_error=cancelled&provider=google');
    assert.equal(sessions(t, user.id), 1);
  } finally {
    t.cleanup();
  }
});

test('Apple: posted answer becomes a GET, the client secret is an ES256 JWT, and the name comes from the form', async () => {
  const t = app({ allowSignup: true });
  try {
    await setupAdmin(t);
    const b = new Browser(t);
    const { url, state, nonce } = await b.start('apple', { from: '/signup' });
    assert.equal(url.origin + url.pathname, 'https://appleid.apple.com/auth/authorize');
    assert.equal(url.searchParams.get('response_mode'), 'form_post');
    assert.equal(url.searchParams.get('scope'), 'name email');

    const code = 'apple-code';
    fake.tokens.set(code, idToken('apple', nonce, { sub: 'apple-sub', email: 'abc@privaterelay.appleid.com', is_private_email: 'true' }));
    const form = new URLSearchParams({ code, state, user: JSON.stringify({ name: { firstName: 'Grace', lastName: 'Hopper' }, email: 'abc@privaterelay.appleid.com' }) });
    // Cross-site: no CSRF header and no Lax cookie on Apple's POST.
    const posted = await t.app.request('/api/v1/auth/oauth/apple/callback', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    assert.equal(posted.status, 303);
    const location = posted.headers.get('location')!;
    assert.ok(location.startsWith('/api/v1/auth/oauth/apple/callback?'));
    const res = await b.request('GET', location, { csrf: false });
    assert.equal(res.headers.get('location'), '/new-workspace');
    assert.equal(one<{ name: string }>(t.db, "SELECT name FROM users WHERE email = 'abc@privaterelay.appleid.com'")?.name, 'Grace Hopper');

    const secret = fake.tokenRequests.at(-1)!.form.get('client_secret')!;
    const [h, p, s] = secret.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    assert.equal(claims.iss, 'TEAM123456');
    assert.equal(claims.sub, signIn.apple!.clientId);
    assert.equal(claims.aud, 'https://appleid.apple.com');
    assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url')));
    assert.equal(appleClientSecret(signIn.apple!).split('.').length, 3);
  } finally {
    t.cleanup();
  }
});

test('a rotated signing key is fetched again; removed accounts and imported ones are not signed in', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    const b = new Browser(t);
    const first = await b.start('google');
    await b.finish('google', first.state, idToken('google', first.nonce, { hd: 'example.com' }));
    fake.keys.google = rsa();
    fake.kids.google = 'g2';
    const b2 = new Browser(t);
    const s2 = await b2.start('google');
    // The cache was filled moments ago, so an unknown key only refetches once a minute has passed.
    jwks.now = () => Date.now() + 120_000;
    assert.equal(await b2.finish('google', s2.state, idToken('google', s2.nonce)), '/');
    jwks.now = Date.now;
    assert.equal(fake.jwksFetches, 2);

    // An imported account is claimed by its email first, never by a sign-in.
    run(t.db, "INSERT INTO users (id, email, name, short_name, pending, created_at) VALUES (500, 'imported@example.com', 'Imp', 'Imp', 1, 0)");
    const b4 = new Browser(t);
    const s4 = await b4.start('google');
    assert.equal(await b4.finish('google', s4.state, idToken('google', s4.nonce, { sub: 'imp', email: 'imported@example.com' })), '/login?signin_error=claim_required&provider=google');
    assert.equal(await b4.me(), 401);

    run(t.db, 'UPDATE users SET removed = 1 WHERE id = ?', user.id);
    const b3 = new Browser(t);
    const s3 = await b3.start('google');
    assert.equal(await b3.finish('google', s3.state, idToken('google', s3.nonce)), '/login?signin_error=failed&provider=google');
    assert.equal(await b3.me(), 401);
  } finally {
    t.cleanup();
  }
});

test('connecting from settings needs the session and an email that is your own; disconnecting keeps a way in', async () => {
  const t = app();
  try {
    const { user, token: session } = await setupAdmin(t);
    const b = new Browser(t);
    b.jar.set('hidoki_session', { value: session, path: '/' });
    assert.equal((await new Browser(t).request('POST', '/api/v1/auth/oauth/google/start', { body: { intent: 'connect' } })).status, 403);

    const mismatch = await b.start('google', { intent: 'connect' });
    assert.equal(await b.finish('google', mismatch.state, idToken('google', mismatch.nonce, { email: 'not-mine@example.com' })),
      '/settings/password?signin_error=email_mismatch&provider=google');
    const ok = await b.start('google', { intent: 'connect' });
    assert.equal(await b.finish('google', ok.state, idToken('google', ok.nonce, { sub: 'mine' })), '/settings/password');
    assert.equal(all(t.db, "SELECT 1 FROM audit_log WHERE operation_id = 'connectLogin'").length, 1);

    const list = await b.request('GET', '/api/v1/me/logins');
    const body = await list.json() as { hasPassword: boolean; available: string[]; logins: { provider: string; email: string }[] };
    assert.equal(body.hasPassword, true);
    assert.deepEqual(body.available, ['google', 'apple']);
    assert.deepEqual(body.logins.map((l) => [l.provider, l.email]), [['google', 'admin@example.com']]);

    // Someone else's Google account can't be taken over by connecting it.
    run(t.db, 'INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?)', user.id, 'apple', 'apple-mine', 'admin@example.com', now());
    const other = await b.start('apple', { intent: 'connect' });
    run(t.db, "UPDATE user_logins SET user_id = (SELECT max(id) FROM users) WHERE subject = 'apple-mine'");
    run(t.db, "INSERT INTO users (id, email, name, short_name, created_at) VALUES (9999, 'x@example.com', 'X', 'X', 0)");
    run(t.db, "UPDATE user_logins SET user_id = 9999 WHERE subject = 'apple-mine'");
    assert.equal(await b.finish('apple', other.state, idToken('apple', other.nonce, { sub: 'apple-mine' })), '/settings/password?signin_error=already_linked&provider=apple');

    assert.equal((await b.request('DELETE', '/api/v1/me/logins/google')).status, 200);
    assert.deepEqual(logins(t).filter((l) => l.user_id === user.id), []);

    // Without a password, the last login stays.
    run(t.db, 'INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?)', user.id, 'google', 'mine', 'admin@example.com', now());
    run(t.db, 'UPDATE users SET password_hash = NULL WHERE id = ?', user.id);
    const refused = await b.request('DELETE', '/api/v1/me/logins/google');
    assert.equal(refused.status, 409);
    assert.equal(logins(t).filter((l) => l.user_id === user.id).length, 1);
  } finally {
    t.cleanup();
  }
});

test('a return path stays on this site', () => {
  assert.equal(sitePath('/w/1/inbox?x=1'), '/w/1/inbox?x=1');
  for (const bad of ['//evil.example', 'https://evil.example', '/\\evil.example', 'evil', '', '/a\nb']) assert.equal(sitePath(bad), null, bad);
});

test('a return path that only leaves the site once resolved is refused, and a failed callback stays here', async () => {
  for (const bad of ['/..//evil.example', '/a/../..//evil.example', '/%2e%2e//evil.example', '/.//evil.example']) assert.equal(sitePath(bad), null, bad);
  assert.equal(sitePath('/a/./b/../c?x=1#frag'), '/a/c?x=1');
  const t = app();
  try {
    await setupAdmin(t);
    const b = new Browser(t);
    const { state } = await b.start('google', { from: '/..//evil.example' });
    // The victim's browser has no sign-in cookie, so the callback fails.
    const res = await new Browser(t).request('GET', `/api/v1/auth/oauth/google/callback?state=${state}&code=x`, { csrf: false });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/login?signin_error=failed&provider=google');
    const kept = await b.start('google', { from: '/w/1/inbox?x=1' });
    const back = await new Browser(t).request('GET', `/api/v1/auth/oauth/google/callback?state=${kept.state}&code=x`, { csrf: false });
    assert.equal(back.headers.get('location'), '/w/1/inbox?x=1&signin_error=failed&provider=google');
  } finally {
    t.cleanup();
  }
});

// The owner's own password reset is how a stolen session is evicted; a login it connected mustn't survive it.
async function resetPassword(t: T, email: string) {
  await t.client().post('/auth/password-reset', { email });
  const token = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)?.[1];
  assert.ok(token, 'a reset link was mailed');
  return t.client().post('/auth/password-reset/confirm', { token, password: 'a whole new password' });
}

test('connecting a login needs a recently confirmed password, a live session at the callback, and tells the owner', async () => {
  const t = app();
  try {
    const { user, token: session } = await setupAdmin(t);
    const b = new Browser(t);
    b.jar.set('hidoki_session', { value: session, path: '/' });
    run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now() - 3600, user.id);
    const stale = await b.request('POST', '/api/v1/auth/oauth/google/start', { body: { intent: 'connect' } });
    assert.equal(stale.status, 403);
    assert.equal(((await stale.json()) as { code: string }).code, 'reauth_required');
    assert.equal((await b.request('POST', '/api/v1/me/reauth', { body: { password: 'correct horse' } })).status, 200);

    // A connect started in a session that is gone by the callback links nothing.
    const started = await b.start('google', { intent: 'connect' });
    run(t.db, 'DELETE FROM sessions WHERE token_hash = ?', hashToken(session));
    assert.equal(await b.finish('google', started.state, idToken('google', started.nonce)), '/settings/password?signin_error=failed&provider=google');
    assert.deepEqual(logins(t), []);

    // Signed in again, the session is fresh and the connect goes through.
    const live = new Browser(t);
    assert.equal((await live.request('POST', '/api/v1/auth/login', { body: { email: 'admin@example.com', password: 'correct horse' } })).status, 200);
    const mailsBefore = t.mails.length;
    const ok = await live.start('google', { intent: 'connect' });
    assert.equal(await live.finish('google', ok.state, idToken('google', ok.nonce, { sub: 'mine' })), '/settings/password');
    assert.equal(logins(t).length, 1);
    const told = t.mails.slice(mailsBefore);
    assert.equal(told.length, 1);
    assert.equal(told[0]!.to, 'admin@example.com');
    assert.match(told[0]!.subject, /Google login connected/);
  } finally {
    t.cleanup();
  }
});

test('a password reset and a primary email change disconnect every Google and Apple login', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    // Connected while the Google account had the owner's email; its email has since moved on.
    run(t.db, 'INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?)', user.id, 'google', 'attacker', 'admin@example.com', now());
    const res = await resetPassword(t, 'admin@example.com');
    assert.equal(res.status, 200);
    assert.equal(res.json.loginsDisconnected, 1);
    assert.deepEqual(logins(t), []);
    const b = new Browser(t);
    const { state, nonce } = await b.start('google');
    assert.equal(await b.finish('google', state, idToken('google', nonce, { sub: 'attacker', email: 'attacker@evil.example' })), '/login?signin_error=signup_disabled&provider=google');
    assert.equal(sessions(t, user.id), 0);

    run(t.db, 'INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?)', user.id, 'apple', 'a-1', 'admin@example.com', now());
    run(t.db, 'INSERT INTO email_changes (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken('change-token'), user.id, 'ada@example.com', now());
    const changed = await t.client().post('/me/email/confirm', { token: 'change-token' });
    assert.equal(changed.status, 200);
    assert.deepEqual(logins(t), []);
  } finally {
    t.cleanup();
  }
});

test('a sign-in started from an invite keeps only its hash, and finishes only in the browser holding it', async () => {
  const t = app();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const inv = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'jordan@example.com', role: 'USER' });
    const token = (inv.json.link as string).split('/invite/')[1]!;
    const b = new Browser(t);
    const r = await b.start('google', { invite: token, from: '/login' });
    const stored = one<{ invite_token: string }>(t.db, 'SELECT invite_token FROM sign_in_attempts')!.invite_token;
    assert.notEqual(stored, token);
    assert.equal(stored, hashToken(token));
    b.jar.delete('hidoki_signin_invite');
    assert.equal(await b.finish('google', r.state, idToken('google', r.nonce, { sub: 'jordan', email: 'jordan@example.com' })), '/login?signin_error=invite_invalid&provider=google');
    assert.equal(all(t.db, "SELECT 1 FROM users WHERE email = 'jordan@example.com'").length, 0);
  } finally {
    t.cleanup();
  }
});

test('signing in links an existing account by email only when the provider can vouch for the address', async () => {
  const t = app();
  try {
    await setupAdmin(t);
    const add = (email: string, password: boolean) => Number(run(t.db, 'INSERT INTO users (email, name, short_name, created_at, password_hash) VALUES (?, ?, ?, 0, ?)',
      email, email, email.split('@')[0], password ? 'some-password-hash' : null).lastInsertRowid);
    const signInWith = async (provider: 'google' | 'apple', claims: Record<string, unknown>) => {
      const b = new Browser(t);
      const { state, nonce } = await b.start(provider);
      return { to: await b.finish(provider, state, idToken(provider, nonce, claims)), me: await b.me() };
    };
    const linked = (id: number) => logins(t).filter((l) => l.user_id === id).map((l) => l.provider);
    const refused = (provider: string) => ({ to: `/login?signin_error=connect_required&provider=${provider}`, me: 401 });

    // With a password: a consumer Google account on a work address, or one from another domain, connects from Settings.
    const work = add('kim@work.example', true);
    assert.deepEqual(await signInWith('google', { sub: 'g-kim', email: 'kim@work.example' }), refused('google'));
    assert.deepEqual(await signInWith('google', { sub: 'g-kim', email: 'kim@work.example', hd: 'other.example' }), refused('google'));
    assert.deepEqual(await signInWith('apple', { sub: 'a-kim', email: 'kim@work.example' }), refused('apple'));
    assert.deepEqual(linked(work), []);
    // A Workspace account on the address's own domain links.
    assert.deepEqual(await signInWith('google', { sub: 'g-kim', email: 'kim@work.example', hd: 'WORK.example' }), { to: '/', me: 200 });
    assert.deepEqual(linked(work), ['google']);

    // Gmail addresses are Google's own.
    const gmail = add('lee@gmail.com', true);
    const googlemail = add('max@googlemail.com', true);
    assert.deepEqual(await signInWith('google', { sub: 'g-lee', email: 'Lee@Gmail.com' }), { to: '/', me: 200 });
    assert.deepEqual(await signInWith('google', { sub: 'g-max', email: 'max@googlemail.com' }), { to: '/', me: 200 });
    assert.deepEqual([linked(gmail), linked(googlemail)], [['google'], ['google']]);

    // No password means no account to take over: either provider links.
    const open = add('ola@work.example', false);
    assert.deepEqual(await signInWith('apple', { sub: 'a-ola', email: 'ola@work.example' }), { to: '/', me: 200 });
    assert.deepEqual(linked(open), ['apple']);

    // An Apple private relay address never links by email, even to an account without a password.
    const relay = add('abc123@privaterelay.appleid.com', false);
    assert.deepEqual(await signInWith('apple', { sub: 'a-other', email: 'abc123@privaterelay.appleid.com' }), refused('apple'));
    assert.deepEqual(linked(relay), []);
  } finally {
    t.cleanup();
  }
});

test('the link rule on its own', () => {
  const id = (email: string, hd: string | null = null) => ({ email, hd });
  assert.equal(mayLinkByEmail('google', id('a@gmail.com'), true), true);
  assert.equal(mayLinkByEmail('google', id('a@googlemail.com'), true), true);
  assert.equal(mayLinkByEmail('google', id('a@x.example', 'x.example'), true), true);
  assert.equal(mayLinkByEmail('google', id('a@x.example'), true), false);
  assert.equal(mayLinkByEmail('google', id('a@x.example', 'y.example'), true), false);
  assert.equal(mayLinkByEmail('apple', id('a@x.example'), true), false);
  assert.equal(mayLinkByEmail('apple', id('a@x.example'), false), true);
  assert.equal(mayLinkByEmail('google', id('a@x.example'), false), true);
  assert.equal(mayLinkByEmail('apple', id('a@privaterelay.appleid.com'), false), false);
});

test('an ID token is refused when it is not valid yet, names another client as azp, marks a header critical or is oversized', async () => {
  const t = app();
  try {
    const { user } = await setupAdmin(t);
    const t0 = Math.floor(Date.now() / 1000);
    const cases: [string, (nonce: string) => string][] = [
      ['not valid until tomorrow', (n) => idToken('google', n, { nbf: t0 + 86400 })],
      ['azp is another client', (n) => idToken('google', n, { azp: 'someone-else' })],
      ['a critical header extension', (n) => idToken('google', n, {}, { header: { alg: 'RS256', kid: fake.kids.google, crit: ['bork'], bork: 1 } })],
      ['oversized', (n) => idToken('google', n, { pad: 'x'.repeat(20_000) })],
    ];
    const outcomes: Record<string, string> = {};
    for (const [label, make] of cases) {
      const b = new Browser(t);
      const { state, nonce } = await b.start('google');
      outcomes[label] = `${await b.finish('google', state, make(nonce))} ${await b.me()}`;
    }
    assert.deepEqual(outcomes, Object.fromEntries(cases.map(([label]) => [label, '/login?signin_error=failed&provider=google 401'])));
    // Control: the same token without the fault signs in, and a matching azp is fine.
    const b = new Browser(t);
    const { state, nonce } = await b.start('google');
    assert.equal(await b.finish('google', state, idToken('google', nonce, { azp: signIn.google!.clientId, nbf: t0 - 10, hd: 'example.com' })), '/');
    assert.equal(await b.me(), 200);
    assert.equal(sessions(t, user.id), 2);
  } finally {
    t.cleanup();
  }
});

test('the token and key requests refuse redirects', async () => {
  const t = app();
  try {
    await setupAdmin(t);
    const seen: { url: string; redirect?: string }[] = [];
    const inner = fake.fetch;
    signInRuntime.fetch = (url, init) => (seen.push({ url, redirect: init?.redirect }), inner(url, init));
    const b = new Browser(t);
    const { state, nonce } = await b.start('google');
    assert.equal(await b.finish('google', state, idToken('google', nonce, { hd: 'example.com' })), '/');
    assert.deepEqual(seen.map((s) => s.url).sort(), [GOOGLE_TOKEN, GOOGLE_JWKS].sort(), 'control: both requests went out');
    for (const s of seen) assert.equal(s.redirect, 'error', s.url);
  } finally {
    t.cleanup();
  }
});

test('key sets are kept by max-age, not s-maxage; no-store and no-cache keep them the shortest time', async () => {
  assert.equal(keySetTtl('public, s-maxage=86400, max-age=60'), 5 * 60_000);
  assert.equal(keySetTtl('max-age=7200'), 7200_000);
  assert.equal(keySetTtl('s-maxage=86400'), 3600_000, 'no max-age: the default hour');
  assert.equal(keySetTtl('no-store'), 5 * 60_000);
  assert.equal(keySetTtl('no-cache, max-age=86400'), 5 * 60_000);
  assert.equal(keySetTtl('max-age=0'), 5 * 60_000);
  assert.equal(keySetTtl(null), 3600_000);

  let clock = 1_000_000;
  const cache = new JwksCache(() => clock);
  let fetches = 0;
  let control = 'public, s-maxage=86400, max-age=60';
  signInRuntime.fetch = async () => (fetches++, Response.json({ keys: [fake.jwk('google')] }, { headers: { 'cache-control': control } }));
  assert.ok(await cache.key(GOOGLE_JWKS, fake.kids.google));
  clock += 6 * 60_000;
  assert.ok(await cache.key(GOOGLE_JWKS, fake.kids.google));
  assert.equal(fetches, 2, 'six minutes on, a max-age=60 set is fetched again');
  control = 'no-store';
  cache.clear();
  fetches = 0;
  await cache.key(GOOGLE_JWKS, fake.kids.google);
  clock += 6 * 60_000;
  await cache.key(GOOGLE_JWKS, fake.kids.google);
  assert.equal(fetches, 2, 'a no-store set is fetched again after five minutes');
});

test('overlapping key lookups share one fetch', async () => {
  const cache = new JwksCache();
  let fetches = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  signInRuntime.fetch = async () => {
    fetches++;
    await gate;
    return Response.json({ keys: [fake.jwk('google')] }, { headers: { 'cache-control': 'max-age=3600' } });
  };
  const lookups = [cache.key(GOOGLE_JWKS, fake.kids.google), cache.key(GOOGLE_JWKS, fake.kids.google), cache.key(GOOGLE_JWKS, 'unknown')];
  release();
  const [a, b, c] = await Promise.all(lookups);
  assert.ok(a && b);
  assert.equal(c, undefined);
  assert.equal(fetches, 1);
});

test('an Apple private relay account signs in again by its saved login, and the address never links another account', async () => {
  const t = app({ allowSignup: true });
  try {
    await setupAdmin(t);
    const relay = 'xyz789@privaterelay.appleid.com';
    const first = new Browser(t);
    const s1 = await first.start('apple');
    assert.equal(await first.finish('apple', s1.state, idToken('apple', s1.nonce, { sub: 'apple-relay', email: relay, is_private_email: 'true' })), '/new-workspace');
    const owner = one<{ id: number }>(t.db, 'SELECT id FROM users WHERE email = ?', relay)!.id;
    const count = userCount(t);
    for (let i = 0; i < 2; i++) {
      const again = new Browser(t);
      const s = await again.start('apple');
      assert.equal(await again.finish('apple', s.state, idToken('apple', s.nonce, { sub: 'apple-relay', email: relay, is_private_email: 'true' })), '/');
      assert.equal(await again.me(), 200, `repeat sign-in ${i + 1}`);
    }
    assert.equal(userCount(t), count, 'no second account');
    assert.deepEqual(logins(t).filter((l) => l.provider === 'apple').map((l) => ({ user_id: l.user_id, subject: l.subject })), [{ user_id: owner, subject: 'apple-relay' }]);
    const other = new Browser(t);
    const s = await other.start('apple');
    assert.equal(await other.finish('apple', s.state, idToken('apple', s.nonce, { sub: 'apple-someone-else', email: relay })), '/login?signin_error=other_login&provider=apple');
    assert.equal(await other.me(), 401);
    assert.equal(logins(t).filter((l) => l.subject === 'apple-someone-else').length, 0);
  } finally {
    t.cleanup();
  }
});

test('the link rule reads the Workspace domain whatever the case of the address', () => {
  assert.equal(mayLinkByEmail('google', { email: 'Ada@Company.com', hd: 'company.com' }, true), true);
  assert.equal(mayLinkByEmail('google', { email: 'Ada@Company.com', hd: 'other.com' }, true), false);
});

test('a login linked by email stays linked when the notice mail cannot be put together', async () => {
  const t = app();
  try {
    await setupAdmin(t);
    const id = Number(run(t.db, 'INSERT INTO users (email, name, short_name, created_at, password_hash) VALUES (?, ?, ?, 0, NULL)', 'ola@work.example', 'Ola', 'ola').lastInsertRowid);
    t.db.exec('ALTER TABLE users RENAME COLUMN lang TO lang_unreadable');
    const b = new Browser(t);
    const { state, nonce } = await b.start('apple');
    assert.equal(await b.finish('apple', state, idToken('apple', nonce, { sub: 'a-ola', email: 'ola@work.example' })), '/');
    assert.deepEqual(logins(t).filter((l) => l.user_id === id).map((l) => l.provider), ['apple']);
  } finally {
    t.cleanup();
  }
});
