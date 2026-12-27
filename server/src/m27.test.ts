import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { BRAND } from './brand.ts';
import { all, one, tx } from './db/db.ts';
import * as ratelimit from './ratelimit.ts';
import { makeTestApp, setupAdmin } from './testing.ts';

const PEER = { incoming: { socket: { remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: 40000 } } };

let t: ReturnType<typeof makeTestApp>;
afterEach(() => {
  t?.cleanup();
  t = undefined!;
});

const login = (email: string, ip: string) => t.app.request('/api/v1/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, 'x-forwarded-for': ip },
  body: JSON.stringify({ email, password: 'wrong-password' }),
}, PEER);

// Retry-After and RateLimit count down in wall-clock seconds, so a second ticking over during one run
// and not the other (a loaded machine) would make two runs differ. Both clocks stand still instead.
function freezeClocks() {
  t.deps.login.backoff.now = () => 2_000_000;
  ratelimit.apiLimits(t.deps).now = () => 2_000_000_000;
}

async function attempts(email: string, ip: string): Promise<string[]> {
  const seen: string[] = [];
  for (let i = 0; i < 7; i++) {
    const res = await login(email, ip);
    const headers = [...res.headers].filter(([k]) => k !== 'date' && k !== 'x-request-id').map(([k, v]) => `${k}=${v}`).sort().join(' ');
    seen.push(`${res.status} ${headers} ${await res.text()}`);
  }
  return seen;
}

test('wrong passwords back off the same way whether or not the email has an account', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  freezeClocks();
  const known = await attempts('admin@example.com', '10.27.0.1');
  assert.match(known[5]!, /^429 .*retry-after=30/);
  assert.deepEqual(await attempts('nobody@example.com', '10.27.0.2'), known);
  assert.match((await attempts('Nobody@Example.com', '10.27.0.3'))[0]!, /^429 /, 'emails are matched case-insensitively');
});

test('no number of tracked unknown emails changes how the next one is answered', async () => {
  t = makeTestApp({ trustProxy: 1 });
  await setupAdmin(t);
  freezeClocks();
  const backoff = t.deps.login.backoff;
  tx(t.db, () => {
    for (let i = 0; i < 25_000; i++) for (let n = 0; n < 5; n++) backoff.fail(`flood${i}@example.com`);
  });
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM login_backoff')!.n, 25_000);
  const known = await attempts('admin@example.com', '10.28.0.1');
  assert.match(known[5]!, /^429 /);
  assert.deepEqual(await attempts('ghost@example.com', '10.28.0.2'), known);
  assert.ok(all<{ email_hash: string }>(t.db, 'SELECT email_hash FROM login_backoff').every((r) => !r.email_hash.includes('@')), 'only keyed hashes are stored');
});

test('backoff rows are keyed by a per-server secret and pruned once they stop mattering', async () => {
  t = makeTestApp();
  await setupAdmin(t);
  let clock = 1_000_000;
  const b = new ratelimit.LoginBackoff(t.db, () => clock);
  assert.equal(b.key('a@example.com'), t.deps.login.backoff.key(' A@Example.com '));
  const other = makeTestApp();
  assert.notEqual(b.key('a@example.com'), new ratelimit.LoginBackoff(other.db).key('a@example.com'), 'another server keys differently');
  other.cleanup();
  b.fail('a@example.com');
  for (let i = 0; i < 5; i++) b.fail('b@example.com');
  clock += 3601;
  const c = b.begin('c@example.com');
  if (c.fail) c.release();
  assert.equal(one(t.db, 'SELECT 1 FROM login_backoff WHERE email_hash = ?', b.key('a@example.com')), undefined, 'an idle row is pruned');
  assert.equal(b.failures('b@example.com').failures, 0);
});
