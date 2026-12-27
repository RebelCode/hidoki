import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { PROXY_MAX_BYTES, proxyNet, type Transport, type UpstreamResponse } from '../services/image-proxy.ts';
import type { Lookup } from '../services/ssrf.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { proxyLimitsFor } from './media.ts';

// Every upstream answer here comes from fakes: the lookup and transport are swapped before each
// test, so nothing leaves the machine.

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'), Buffer.alloc(16)]);
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([30, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif'), Buffer.alloc(4), Buffer.from('avifmif1miaf'), Buffer.alloc(8)]);

type Answer = { status?: number; headers?: Record<string, string>; body?: Buffer | Buffer[] | (() => AsyncIterable<Uint8Array>) };
type Seen = { url: string; address: string; headers: Record<string, string> };

let t: ReturnType<typeof makeTestApp>;
let dns: Record<string, string[]>;
let lookups: string[];
let seen: Seen[];
let answers: Record<string, Answer | (() => Promise<UpstreamResponse>)>;
let hung: (() => void)[];
const saved = { ...proxyNet };

// An upstream that never answers until the test lets it go (or the fetch times out).
const hang = () => new Promise<UpstreamResponse>((_, reject) => hung.push(() => reject(new Error('connect ECONNRESET'))));

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
// A few turns of the event loop, for asserting that something did not happen.
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const lookup: Lookup = async (host) => {
  lookups.push(host);
  const addrs = dns[host];
  if (!addrs) throw Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND' });
  return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

const transport: Transport = async ({ url, pin, headers }) => {
  seen.push({ url: url.href, address: pin.address, headers });
  const a = answers[url.href];
  if (!a) throw new Error('connect ECONNREFUSED');
  if (typeof a === 'function') return a();
  const body = a.body ?? PNG;
  let destroyed = false;
  return {
    status: a.status ?? 200,
    headers: { 'content-type': 'image/png', ...a.headers },
    body: typeof body === 'function' ? body() : (async function* () {
      for (const chunk of Array.isArray(body) ? body : [body]) {
        if (destroyed) return;
        yield chunk;
      }
    })(),
    destroy: () => void (destroyed = true),
  };
};

beforeEach(() => {
  t = makeTestApp();
  dns = { 'img.example': ['93.184.215.14'], 'cdn.example': ['93.184.215.15'], 'v6.example': ['2606:4700:4700::1111'] };
  lookups = [];
  seen = [];
  answers = {};
  hung = [];
  Object.assign(proxyNet, { lookup, transport, timeoutMs: 200 });
});
afterEach(() => {
  for (const h of hung) h();
  Object.assign(proxyNet, saved);
  t.cleanup();
});

const path = (url: string) => '/media/proxy?url=' + encodeURIComponent(url);

async function signedIn() {
  const { admin, user, token } = await setupAdmin(t);
  // An image answer holds its turn until it's read, so the helper reads it.
  const get = async (url: string) => {
    const r = await admin.req('GET', path(url));
    if (r.status === 200) await r.res.arrayBuffer();
    return r;
  };
  return { admin, user, token: token as string, get };
}

test('an external image comes back with the sniffed type and locked-down headers, and nothing about the reader goes upstream', async () => {
  const { admin, get } = await signedIn();
  answers['https://img.example/a.png?x=1'] = { body: PNG };
  const res = await admin.req('GET', path('https://img.example/a.png?x=1'), undefined, { referer: 'https://hidoki.test/w/1', 'user-agent': 'ReaderBrowser/1.0' });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.res.arrayBuffer()), PNG);
  const h = res.res.headers;
  assert.equal(h.get('content-type'), 'image/png');
  assert.equal(h.get('cache-control'), 'private, max-age=86400');
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('content-security-policy'), "default-src 'none'");
  assert.equal(h.get('content-disposition'), 'inline');
  assert.equal(h.get('content-length'), String(PNG.length));

  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.address, '93.184.215.14', 'connects to the address that was checked');
  const sent = Object.fromEntries(Object.entries(seen[0]!.headers).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of ['cookie', 'authorization', 'referer', 'x-requested-with']) assert.equal(sent[k], undefined, k);
  assert.doesNotMatch(sent['user-agent']!, /ReaderBrowser/);
  assert.match(sent['user-agent']!, /image-proxy/);

  // Every allowed type, each identified by its bytes; a declared type the bytes contradict loses to them.
  const cases: [Buffer, string, string][] = [[JPEG, 'image/jpeg', 'image/jpeg'], [GIF, 'image/gif', 'image/gif'], [WEBP, 'image/webp', 'image/webp'],
    [AVIF, 'image/avif', 'image/avif'], [JPEG, 'image/png', 'image/jpeg'], [PNG, 'IMAGE/PNG; charset=binary', 'image/png']];
  for (const [i, [body, declared, served]] of cases.entries()) {
    answers['https://v6.example/' + i] = { body, headers: { 'content-type': declared } };
    const r = await get('https://v6.example/' + i);
    assert.equal(r.status, 200, declared);
    assert.equal(r.res.headers.get('content-type'), served, declared);
  }
  assert.equal(seen.at(-1)!.address, '2606:4700:4700::1111');
});

test('the proxy needs a signed-in caller: cookie, session bearer, legacy token, or a token with files:read', async () => {
  const { admin, user, token } = await signedIn();
  answers['https://img.example/a.png'] = {};
  assert.equal((await t.client().req('GET', path('https://img.example/a.png'))).status, 401);
  const bearer = async (b: string) => {
    const r = await t.app.request('/api/v1' + path('https://img.example/a.png'), { headers: { authorization: 'Bearer ' + b } });
    await r.arrayBuffer();
    return r;
  };
  assert.equal((await bearer('not-a-token')).status, 401);
  assert.equal((await bearer(token)).status, 200, 'session token as bearer (the native apps)');
  const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
  assert.equal((await bearer(legacy)).status, 200);
  const mint = (scopes: string[]) => issueCredential(t.db, { kind: 'pat', userId: user.id, scopes }).token;
  const noScope = await bearer(mint(['threads:read']));
  assert.equal(noScope.status, 403);
  assert.equal((await bearer(mint(['files:read']))).status, 200);
  assert.equal(seen.length, 3, 'only the authorized calls fetched');
});

test('400: a missing, relative, non-https, credentialed or non-default-port URL, and nothing is fetched', async () => {
  const { admin, get } = await signedIn();
  const bad = ['', '/api/v1/files/x', 'img.example/a.png', 'http://img.example/a.png', 'ftp://img.example/a.png', 'data:image/png;base64,AAAA',
    'https://u:p@img.example/a.png', 'https://u@img.example/a.png', 'https://img.example:8443/a.png', 'https://img.example:80/a.png', 'https://' + 'a'.repeat(5000) + '.example/'];
  for (const url of bad) {
    const r = await get(url);
    assert.equal(r.status, 400, url);
    assert.equal(r.json.code, 'bad_request', url);
  }
  const missing = await admin.req('GET', '/media/proxy');
  assert.equal(missing.status, 400);
  assert.equal(seen.length + lookups.length, 0);
  // Control: the default port written out is the default port.
  answers['https://img.example/a.png'] = {};
  assert.equal((await get('https://img.example:443/a.png')).status, 200);
});

test('SSRF: private, loopback, link-local, CGNAT, metadata and mapped addresses are refused, literal or from DNS', async () => {
  const { get } = await signedIn();
  const literals = ['https://127.0.0.1/a.png', 'https://10.0.0.1/a.png', 'https://169.254.169.254/latest/meta-data', 'https://100.64.0.1/',
    'https://[::1]/', 'https://[fe80::1]/', 'https://[fd00:ec2::254]/', 'https://[::ffff:192.168.0.1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://0.0.0.0/',
    'https://224.0.0.1/', 'https://0x7f000001/', 'https://localhost/'];
  dns.localhost = ['127.0.0.1'];
  Object.assign(dns, {
    'internal.example': ['10.0.0.5'], 'meta.example': ['169.254.169.254'], 'mixed.example': ['93.184.215.14', '192.168.1.1'],
    'mapped.example': ['::ffff:127.0.0.1'], 'cgnat.example': ['100.100.0.1'], 'v6local.example': ['fd12::1'], 'gce.example': ['fd00:ec2::254'],
  });
  const viaDns = ['internal', 'meta', 'mixed', 'mapped', 'cgnat', 'v6local', 'gce'].map((h) => `https://${h}.example/a.png`);
  for (const url of [...literals, ...viaDns]) {
    const r = await get(url);
    assert.equal(r.status, 400, url);
  }
  assert.equal(seen.length, 0, 'no connection was opened to any of them');
  // Control: a public answer passes.
  answers['https://img.example/a.png'] = {};
  assert.equal((await get('https://img.example/a.png')).status, 200);
});

test('redirects are followed by hand, at most three, and every hop is checked like the first', async () => {
  const { get } = await signedIn();
  dns['internal.example'] = ['10.0.0.5'];
  dns['rebind.example'] = ['192.168.0.10'];
  const to = (location: string): Answer => ({ status: 302, headers: { location }, body: Buffer.alloc(0) });

  answers['https://img.example/private'] = to('https://internal.example/a.png');
  answers['https://internal.example/a.png'] = {};
  assert.equal((await get('https://img.example/private')).status, 502);
  answers['https://img.example/literal'] = to('https://169.254.169.254/latest/meta-data');
  assert.equal((await get('https://img.example/literal')).status, 502);
  answers['https://img.example/rebind'] = { status: 307, headers: { location: 'https://rebind.example/a.png' } };
  assert.equal((await get('https://img.example/rebind')).status, 502);
  answers['https://img.example/http'] = to('http://img.example/a.png');
  assert.equal((await get('https://img.example/http')).status, 502);
  answers['https://img.example/port'] = to('https://img.example:8080/a.png');
  assert.equal((await get('https://img.example/port')).status, 502);
  answers['https://img.example/creds'] = to('https://u:p@img.example/a.png');
  assert.equal((await get('https://img.example/creds')).status, 502);
  answers['https://img.example/nowhere'] = { status: 301, headers: {} };
  assert.equal((await get('https://img.example/nowhere')).status, 502);
  assert.equal(seen.length, 7);
  for (const s of seen) {
    const u = new URL(s.url);
    assert.equal(u.hostname, 'img.example', 'a refused hop is never connected to: ' + s.url);
    assert.equal(s.address, '93.184.215.14');
  }

  // Three hops (one relative, one to another host, re-resolved) succeed; a fourth is too many.
  seen = [];
  lookups = [];
  answers['https://img.example/r1'] = to('/r2');
  answers['https://img.example/r2'] = to('https://cdn.example/r3');
  answers['https://cdn.example/r3'] = { status: 308, headers: { location: 'https://img.example/final.png' } };
  answers['https://img.example/final.png'] = { body: PNG };
  const ok = await get('https://img.example/r1');
  assert.equal(ok.status, 200);
  assert.deepEqual(seen.map((s) => [s.url, s.address]), [
    ['https://img.example/r1', '93.184.215.14'], ['https://img.example/r2', '93.184.215.14'],
    ['https://cdn.example/r3', '93.184.215.15'], ['https://img.example/final.png', '93.184.215.14'],
  ]);
  assert.deepEqual(lookups, ['img.example', 'img.example', 'cdn.example', 'img.example'], 'every hop resolved and checked');
  answers['https://img.example/r0'] = to('/r1');
  assert.equal((await get('https://img.example/r0')).status, 502);
});

test('415: only PNG, JPEG, GIF, WebP and AVIF, declared by the host and proven by the bytes', async () => {
  const { get } = await signedIn();
  const cases: [string, Buffer][] = [
    ['image/png', Buffer.from('<!doctype html><script>alert(1)</script>')],
    ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['image/png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['text/html', PNG],
    ['application/octet-stream', PNG],
    ['', PNG],
    ['image/bmp', Buffer.from('BM')],
    ['image/png', Buffer.alloc(0)],
  ];
  for (const [i, [type, body]] of cases.entries()) {
    answers['https://img.example/' + i] = { body, headers: { 'content-type': type } };
    const r = await get('https://img.example/' + i);
    assert.equal(r.status, 415, `${type} #${i}`);
    assert.equal(r.json.code, 'unsupported_media_type');
    assert.match(r.res.headers.get('content-type')!, /problem\+json/);
  }
});

test('413: the 10 MB cap is enforced while reading, whatever Content-Length says', async () => {
  const { get } = await signedIn();
  const MB = Buffer.alloc(1024 * 1024);
  MB.set(PNG);
  let pulled = 0;
  answers['https://img.example/liar'] = { headers: { 'content-length': '100' }, body: () => (async function* () {
    for (let i = 0; i < 50; i++) {
      pulled++;
      yield MB;
    }
  })() };
  const liar = await get('https://img.example/liar');
  assert.equal(liar.status, 413);
  assert.equal(liar.json.code, 'too_large');
  assert.ok(pulled <= 11, `stopped reading at the cap, pulled ${pulled} MB`);

  answers['https://img.example/declared'] = { headers: { 'content-length': String(PROXY_MAX_BYTES + 1) }, body: () => (async function* () {
    throw new Error('the body was read');
  })() };
  assert.equal((await get('https://img.example/declared')).status, 413);

  answers['https://img.example/chunked'] = { body: Array(11).fill(MB) };
  assert.equal((await get('https://img.example/chunked')).status, 413);
  // Control: exactly the cap is allowed.
  answers['https://img.example/exact'] = { body: Array(10).fill(MB) };
  assert.equal((await get('https://img.example/exact')).status, 200);
});

test('502: an upstream error status, a refused connection, a name that does not resolve, or a timeout', async () => {
  const { get } = await signedIn();
  answers['https://img.example/404'] = { status: 404 };
  answers['https://img.example/500'] = { status: 500 };
  answers['https://img.example/304'] = { status: 304 };
  for (const p of ['404', '500', '304']) {
    const r = await get('https://img.example/' + p);
    assert.equal(r.status, 502, p);
    assert.equal(r.json.code, 'bad_gateway');
  }
  assert.equal((await get('https://img.example/refused')).status, 502);
  assert.equal((await get('https://gone.example/a.png')).status, 502);

  answers['https://img.example/hang'] = () => new Promise(() => {});
  const started = Date.now();
  assert.equal((await get('https://img.example/hang')).status, 502);
  answers['https://img.example/slow-body'] = { body: () => (async function* () {
    yield PNG;
    await new Promise(() => {});
  })() };
  assert.equal((await get('https://img.example/slow-body')).status, 502);
  assert.ok(Date.now() - started < 5000);
});

// The proxy's allowance on a stopped clock, so nothing trickles back in while a test runs.
function freezeClock() {
  const bucket = proxyLimitsFor(t.deps).bucket;
  let now = Date.now();
  bucket.now = () => now;
  return (ms: number) => void (now += ms);
}

test('each user has their own rate limit on the proxy', async () => {
  const { admin, get } = await signedIn();
  const { client: other } = await inviteUser(t, admin, 1, 'm@example.com');
  const tick = freezeClock();
  let limited: Awaited<ReturnType<typeof get>> | null = null;
  let at = 0;
  while (at < 300 && !limited) {
    at++;
    const r = await get('https://img.example:1/');
    if (r.status === 429) limited = r;
  }
  assert.ok(limited, 'never limited');
  assert.equal(at, 241, 'the burst is 240');
  assert.equal(limited.json.code, 'rate_limited');
  assert.ok(limited.res.headers.get('retry-after'));
  assert.equal((await other.req('GET', path('https://img.example:1/'))).status, 400, 'another person has their own allowance');
  tick(250);
  assert.equal((await get('https://img.example:1/')).status, 400, 'one comes back after a quarter second');
  assert.equal((await get('https://img.example:1/')).status, 429);
});

test('concurrent requests over the limit are refused at admission, not let through to queue', async () => {
  const { get } = await signedIn();
  freezeClock();
  answers['https://img.example/hang'] = hang;
  // Spend all but three of the 240 by hand; each refused URL still costs one.
  for (let i = 0; i < 237; i++) await get('https://img.example:1/');
  const pending = Array.from({ length: 20 }, () => get('https://img.example/hang'));
  await until('three fetches', () => seen.length === 3);
  for (const h of hung.splice(0)) h();
  const burst = await Promise.all(pending);
  const admitted = burst.filter((r) => r.status !== 429).length;
  assert.equal(admitted, 3, `admitted ${admitted} of 20`);
  assert.equal(seen.length, admitted, 'only admitted requests reached the upstream');
  for (const r of burst.filter((x) => x.status === 429)) assert.ok(r.res.headers.get('retry-after'));
});

test('one person has a few upstream fetches at a time and the rest wait their turn; others are unaffected', async () => {
  const { admin, get } = await signedIn();
  const { client: other } = await inviteUser(t, admin, 1, 'm@example.com');
  answers['https://img.example/hang'] = hang;
  answers['https://img.example/a.png'] = {};
  const held = Array.from({ length: 6 }, () => get('https://img.example/hang'));
  await until('six fetches', () => seen.length === 6);
  const queued = get('https://img.example/a.png');
  await settle();
  assert.equal(seen.length, 6, 'the seventh waits for a free turn');
  const elsewhere = await other.req('GET', path('https://img.example/a.png'));
  assert.equal(elsewhere.status, 200, 'another person goes straight through');
  await elsewhere.res.arrayBuffer();
  for (const h of hung.splice(0)) h();
  assert.deepEqual((await Promise.all(held)).map((r) => r.status), Array(6).fill(502));
  assert.equal((await queued).status, 200, 'the waiting fetch runs once a turn frees up');

  // Past the person's queue, a request is refused rather than held.
  seen = [];
  const flood = Array.from({ length: 70 }, () => get('https://img.example/hang'));
  await until('six fetches', () => seen.length === 6);
  await settle();
  const over = await get('https://img.example/a.png');
  assert.equal(over.status, 429);
  assert.equal(seen.length, 6);
  // Let the held fetches go at once rather than waiting out each one's timeout.
  answers['https://img.example/hang'] = { status: 500 };
  for (const h of hung.splice(0)) h();
  assert.deepEqual((await Promise.all(flood)).map((r) => r.status), Array(70).fill(502), 'six held and sixty-four queued');
});
