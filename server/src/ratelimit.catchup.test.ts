import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from './auth/credentials.ts';
import * as ratelimit from './ratelimit.ts';
import { Client, makeTestApp, setupAdmin } from './testing.ts';

type T = ReturnType<typeof makeTestApp>;

async function device(t: T): Promise<Client> {
  const c = t.client();
  const res = await c.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  assert.equal(res.status, 200);
  c.cookie = null;
  c.bearer = res.json.token;
  return c;
}

// RateLimit: "catchup";a=2;w=60;c=1, ... -> { catchup: { a: 2, w: 60, c: 1 } }
function limits(header: string | null): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const item of (header ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, ...params] = item.split(';');
    out[JSON.parse(name!)] = Object.fromEntries(params.map((p) => p.split('=')).map(([k, v]) => [k!, Number(v)]));
  }
  return out;
}

test('a Mac and an iPhone catching up at once are not throttled by the shared per-user quota', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const thread = (await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 't', content: 'x' })).json.thread;
    const [mac, phone] = await Promise.all([device(t), device(t)]);
    const statuses = new Map<number, number>();
    const count = (s: number) => statuses.set(s, (statuses.get(s) ?? 0) + 1);
    // Each device pages through its gap 300 times (60,000 messages at 200 a page) and refreshes
    // its metadata between pages, the way the native apps' catchUp does.
    const catchUp = async (c: Client) => {
      for (let i = 0; i < 300; i++) {
        count((await c.get(`/threads/${thread.id}/comments?afterObjIndex=0&limit=500&includeDeleted=1`)).status);
        if (i % 30 === 0) {
          count((await c.get(`/threads/${thread.id}`)).status);
          count((await c.get(`/channels/${workspace.defaultChannelId}/threads`)).status);
        }
      }
    };
    await Promise.all([catchUp(mac), catchUp(phone)]);
    assert.deepEqual([...statuses], [[200, 640]]);
    const last = await mac.get(`/threads/${thread.id}/comments?afterObjIndex=0`);
    assert.match(last.res.headers.get('ratelimit-policy')!, /"catchup";q=1200;w=60, "catchup-user";q=3600;w=60/);
    assert.equal(limits(last.res.headers.get('ratelimit')).catchup!.a, 1200 - 311);
    assert.equal(limits(last.res.headers.get('ratelimit'))['catchup-user']!.a, 3600 - 621);
  } finally {
    t.cleanup();
  }
});

test('the catch-up quota is per device, refuses with Retry-After, and scoped tokens keep the default policy', async () => {
  const t = makeTestApp();
  try {
    const { admin, user, workspace } = await setupAdmin(t);
    const thread = (await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 't', content: 'x' })).json.thread;
    const l = ratelimit.apiLimits(t.deps);
    l.catchup = { quota: 3, windowSec: 60 };
    const [mac, phone] = await Promise.all([device(t), device(t)]);
    const path = `/threads/${thread.id}/comments?afterObjIndex=0`;
    for (let i = 0; i < 3; i++) assert.equal((await mac.get(path)).status, 200);
    const refused = await mac.get(path);
    assert.equal(refused.status, 429);
    assert.deepEqual(refused.json, { error: { code: 'rate_limited', message: 'Too many requests, slow down' } });
    assert.ok(Number(refused.res.headers.get('retry-after')) > 0);
    assert.equal((await phone.get(path)).status, 200, 'the other device has its own window');
    assert.equal((await mac.get(`/threads/${thread.id}`)).status, 200, 'other reads still spend the default policy');

    const scoped = issueCredential(t.db, { userId: user.id, kind: 'pat', scopes: ['threads:read'] }).token;
    const pat = t.client();
    pat.bearer = scoped;
    const read = await pat.get(`/threads/${thread.id}/comments`);
    assert.equal(read.status, 200);
    const current = limits(read.res.headers.get('ratelimit'));
    assert.ok(current.default, 'a scoped token spends its default policy');
    assert.equal(current.catchup, undefined);
  } finally {
    t.cleanup();
  }
});

test('minting more sessions buys no more catch-up throughput', async () => {
  const t = makeTestApp();
  try {
    const { admin, user, workspace } = await setupAdmin(t);
    const thread = (await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 't', content: 'x' })).json.thread;
    const l = ratelimit.apiLimits(t.deps);
    l.catchup = { quota: 5, windowSec: 60 };
    l.catchupUser = { quota: 15, windowSec: 60 };
    const path = `/threads/${thread.id}/comments?afterObjIndex=0`;
    const served = async (devices: Client[]) => {
      let ok = 0;
      for (const d of devices) for (let i = 0; i < 6; i++) if ((await d.get(path)).status === 200) ok++;
      return ok;
    };
    const three: Client[] = [];
    for (let i = 0; i < 3; i++) three.push(await device(t));
    assert.equal(await served(three), 15, 'three devices use the whole owner window');

    l.capacity(20_000);
    const ten: Client[] = [];
    for (let i = 0; i < 10; i++) ten.push(await device(t));
    assert.equal(await served(ten), 15, 'ten sessions get no more than three');
    assert.ok(l.catchupDevices.get(`u:${user.id}`)!.size <= 4, 'device windows per owner are capped');

    // The cost a registry read declares is what it spends.
    l.capacity(20_000);
    const meters = l.catchupMeters('session', 'h', 'u:999', 5);
    assert.deepEqual(meters.map((m) => [m.name, m.cost]), [['catchup', 5], ['catchup-user', 5]]);
  } finally {
    t.cleanup();
  }
});
