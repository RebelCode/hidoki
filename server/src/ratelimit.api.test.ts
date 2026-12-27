import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { defineRoute } from './api/registry.ts';
import { testOperations } from './api/testkit.ts';
import { createApp } from './app.ts';
import { issueCredential, type IssueOptions } from './auth/credentials.ts';
import { openDb, run } from './db/db.ts';
import { migrate } from './db/migrate.ts';
import * as ratelimit from './ratelimit.ts';
import { Hub } from './realtime/hub.ts';
import { prepareSetupCode } from './services/setup.ts';
import { Client, inviteUser, setupAdmin, testConfig } from './testing.ts';

const rlOperations = [
  defineRoute({
    operationId: 'rlWrite',
    method: 'POST',
    path: '/rl/rows',
    summary: 'Write a row',
    scopes: ['threads:write'],
    handler: ({ deps, mutate, requestId }) => {
      mutate({}, () => run(deps.db, 'INSERT INTO settings (key, value) VALUES (?, ?)', `rl:${requestId}`, 'x'));
      return { status: 201, body: { ok: true } };
    },
  }),
  defineRoute({
    operationId: 'rlExpensiveRead',
    method: 'GET',
    path: '/rl/expensive',
    summary: 'A read that costs five units',
    scopes: ['threads:read'],
    cost: 5,
    handler: () => ({ body: { ok: true } }),
  }),
];

function makeApp() {
  const config = testConfig();
  const db = openDb(':memory:');
  migrate(db);
  prepareSetupCode(db, config.setupCode);
  const { app, api, deps } = createApp({ db, config, hub: new Hub(db), mailer: { enabled: false, send: async () => {} }, operations: [...testOperations, ...rlOperations] });
  return {
    app, api, deps, db,
    client: () => new Client(app),
    mint: (userId: number, opts: Omit<IssueOptions, 'userId'>) => issueCredential(db, { userId, ...opts }).token,
    cleanup: () => db.close(),
  };
}

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function call(app: App, method: string, url: string, bearer?: string) {
  const headers: Record<string, string> = { 'x-requested-with': 'hidoki' };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (method !== 'GET') headers['content-type'] = 'application/json';
  const res = await app.request(`/api/v1${url}`, { method, headers, body: method === 'GET' ? undefined : '{}' });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json };
}

// RateLimit: "write";a=2;w=60;c=1, ... -> { write: { a: 2, w: 60, c: 1 } }
function limits(header: string | null): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const item of (header ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, ...params] = item.split(';');
    out[JSON.parse(name!)] = Object.fromEntries(params.map((p) => p.split('=')).map(([k, v]) => [k!, Number(v)]));
  }
  return out;
}

async function setup() {
  const t = makeApp();
  const { admin, user, workspace, token } = await setupAdmin(t as any);
  return { t, admin, user, workspace, session: token };
}

test('an agent draining its write bucket leaves its owner untouched', async () => {
  const { t, user, session } = await setup();
  try {
    let clock = 1_000_000;
    const limiter = ratelimit.apiLimits(t.deps);
    limiter.now = () => clock;
    limiter.policies.agent.write = { quota: 3, windowSec: 60 };
    const agent = t.mint(user.id, { kind: 'agk', scopes: ['threads:write'] });
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await call(t.app, 'POST', '/rl/rows', agent)).status);
    const refused = await call(t.app, 'POST', '/rl/rows', agent);
    assert.deepEqual([...statuses, refused.status], [201, 201, 201, 429]);
    assert.equal(refused.headers.get('content-type'), 'application/problem+json');
    assert.equal(refused.json.code, 'rate_limited');
    assert.equal(refused.json.policy, 'write');
    assert.equal(refused.json.retryable, true);
    assert.equal(refused.headers.get('retry-after'), '60');
    assert.equal(limits(refused.headers.get('ratelimit')).write!.a, 0);

    const owner = await call(t.app, 'POST', '/rl/rows', pat);
    assert.equal(owner.status, 201, "the owner's token has its own bucket");
    assert.equal(limits(owner.headers.get('ratelimit')).write!.a, 119);
    assert.equal((await call(t.app, 'POST', '/rl/rows', session)).status, 201, "the owner's session too");

    clock += 30_000;
    const later = await call(t.app, 'POST', '/rl/rows', agent);
    assert.equal(later.status, 429);
    assert.equal(later.headers.get('retry-after'), '30');
    clock += 30_000;
    assert.equal((await call(t.app, 'POST', '/rl/rows', agent)).status, 201, 'the window resets');
  } finally {
    t.cleanup();
  }
});

test('RateLimit and RateLimit-Policy ride on every response', async () => {
  const { t, user, session, workspace } = await setup();
  try {
    const agent = t.mint(user.id, { kind: 'agk', scopes: ['threads:read'] });
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const cases = [
      ['registry write', await call(t.app, 'POST', '/test/notes', session), 422],
      ['registry read', await call(t.app, 'GET', '/test/notes/none', pat), 404],
      ['scope denial', await call(t.app, 'POST', '/rl/rows', pat), 403],
      ['legacy route', await call(t.app, 'GET', '/workspaces', session), 200],
      ['scoped on a legacy route', await call(t.app, 'GET', '/workspaces', pat), 403],
      ['search', await call(t.app, 'GET', `/workspaces/${workspace.id}/search?q=x`, session), 200],
      ['unknown route', await call(t.app, 'GET', '/nowhere', session), 404],
      ['anonymous', await call(t.app, 'GET', '/health'), 200],
      ['bad credential', await call(t.app, 'GET', '/workspaces', 'hdk_pat_nope'), 401],
      ['agent read', await call(t.app, 'GET', '/test/notes/none', agent), 404],
    ] as const;
    for (const [name, res, status] of cases) {
      assert.equal(res.status, status, name);
      const policy = res.headers.get('ratelimit-policy') ?? '';
      assert.match(policy, /"default";q=\d+;w=60/, name);
      const current = limits(res.headers.get('ratelimit'));
      // Search costs 5 (API-SPEC 3.7); everything else here costs 1.
      const cost = name === 'search' ? 5 : 1;
      assert.ok(current.default && current.default.a >= 0 && current.default.w > 0 && current.default.c === cost, `${name}: ${res.headers.get('ratelimit')}`);
    }
    assert.match(cases[3][1].headers.get('ratelimit-policy')!, /^"default";q=600;w=60, "write";q=120;w=60, "search";q=30;w=60$/);
    assert.match(cases[1][1].headers.get('ratelimit-policy')!, /^"default";q=600;w=60, "write";q=120;w=60, "search";q=30;w=60$/);
    assert.match(cases[9][1].headers.get('ratelimit-policy')!, /^"default";q=300;w=60, "write";q=60;w=60, "search";q=20;w=60$/);
    assert.ok(limits(cases[5][1].headers.get('ratelimit')).search, 'search reports its own policy');
    assert.ok(limits(cases[0][1].headers.get('ratelimit')).write, 'writes report the write policy');
  } finally {
    t.cleanup();
  }
});

test('a registry cost is charged to the default policy and reported as c', async () => {
  const { t, user } = await setup();
  try {
    const pat = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    const first = await call(t.app, 'GET', '/rl/expensive', pat);
    assert.equal(first.status, 200);
    assert.deepEqual(limits(first.headers.get('ratelimit')).default, { a: 595, w: 60, c: 5 });
    const limiter = ratelimit.apiLimits(t.deps);
    limiter.policies.pat.default = { quota: 7, windowSec: 60 };
    const refused = await call(t.app, 'GET', '/rl/expensive', pat);
    assert.equal(refused.status, 429);
    assert.equal(refused.json.policy, 'default');
    assert.ok(Number(refused.headers.get('retry-after')) > 0);
  } finally {
    t.cleanup();
  }
});

test('sessions keep the posting bucket and the legacy error body, now with Retry-After', async () => {
  const { t, admin, workspace } = await setup();
  try {
    const thread = (await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 't', content: 'x' })).json.thread;
    (t.deps.buckets as { post: ratelimit.TokenBucket }).post = new ratelimit.TokenBucket(2, 0.5);
    const statuses: number[] = [];
    let last: Awaited<ReturnType<Client['req']>> | null = null;
    for (let i = 0; i < 3; i++) {
      last = await admin.post(`/threads/${thread.id}/comments`, { content: `c${i}` });
      statuses.push(last.status);
    }
    assert.deepEqual(statuses, [201, 201, 429]);
    assert.deepEqual(last!.json, { error: { code: 'rate_limited', message: 'Too many requests, slow down' } });
    assert.equal(last!.res.headers.get('retry-after'), '2');
    assert.equal(limits(last!.res.headers.get('ratelimit')).write!.a, 0);
    assert.match(last!.res.headers.get('ratelimit-policy')!, /"write";q=2;w=4/);
    assert.equal((await admin.get(`/threads/${thread.id}`)).status, 200, 'reads still work');
  } finally {
    t.cleanup();
  }
});

test('a HEAD request is classified like the GET it routes to', async () => {
  const { t, admin, workspace } = await setup();
  try {
    (t.deps.buckets as { search: ratelimit.TokenBucket }).search = new ratelimit.TokenBucket(1, 0.0001);
    assert.equal((await admin.get(`/workspaces/${workspace.id}/search?q=x`)).status, 200);
    const head = await t.app.request(`/api/v1/workspaces/${workspace.id}/search?q=x`, { method: 'HEAD', headers: { cookie: admin.cookie! } });
    assert.equal(head.status, 429, 'HEAD spends the search bucket too');
    assert.equal(limits(head.headers.get('ratelimit')).search!.a, 0);
  } finally {
    t.cleanup();
  }
});

test('churning new partitions cannot evict and so reset an existing window', async () => {
  const { t } = await setup();
  try {
    const l = ratelimit.apiLimits(t.deps);
    l.capacity(3);
    l.policies.agent.write = { quota: 1, windowSec: 60 };
    const writeMeter = (partition: string) => l.meters('agent', partition, null, { write: true, search: false }, 1).find((m) => m.name === 'write')!;
    const spend = (partition: string) => {
      const ms = l.meters('agent', partition, null, { write: true, search: false }, 1);
      if (ms.every((m) => m.admits?.() ?? true)) ms.forEach((m) => m.take());
    };
    spend('c:1');
    assert.equal(writeMeter('c:1').available(), 0);
    for (let i = 2; i < 40; i++) spend(`c:${i}`);
    assert.equal(writeMeter('c:1').available(), 0, 'the spent window survives the churn');
    for (let i = 0; i < 40; i++) spend(`ip:10.0.0.${i}`);
    for (let i = 0; i < 40; i++) l.meters('anonymous', `ip:10.0.0.${i}`, null, { write: false, search: false }, 1).forEach((m) => (m.admits?.() ?? true) && m.take());
    assert.equal(writeMeter('c:1').available(), 0, 'another class has its own store');
  } finally {
    t.cleanup();
  }
});

test('a full store sends a new owner to the shared overflow window while existing owners keep theirs', async () => {
  const { t, admin, user, workspace } = await setup();
  try {
    const { user: other } = await inviteUser(t as any, admin, workspace.id, 'other@example.com');
    const l = ratelimit.apiLimits(t.deps);
    l.capacity(2);
    const mine = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    const theirs = t.mint(other.id, { kind: 'pat', scopes: ['threads:write'] });
    const first = await call(t.app, 'POST', '/rl/rows', mine);
    assert.equal(first.status, 201);
    assert.equal(l.windows.pat.map.size, 2, 'default and write for one owner fill the store');
    const overflow = await call(t.app, 'POST', '/rl/rows', theirs);
    assert.equal(overflow.status, 201, 'a new owner is served from the overflow window');
    assert.match(overflow.headers.get('ratelimit-policy')!, /"write";q=120/);
    assert.equal(limits(overflow.headers.get('ratelimit')).write!.a, 119, 'the owner has its own overflow window');
    const again = await call(t.app, 'POST', '/rl/rows', mine);
    assert.equal(again.status, 201);
    assert.equal(limits(again.headers.get('ratelimit')).write!.a, 118, 'the existing owner keeps its own window');
    assert.ok(!l.windows.pat.map.has(`write\nu:${other.id}`), 'nothing live was evicted to make room');
  } finally {
    t.cleanup();
  }
});

test('an attacker filling the anonymous store cannot lock out a new visitor from another /48', async () => {
  const { t } = await setup();
  try {
    const l = ratelimit.apiLimits(t.deps);
    l.capacity(64);
    const visit = (partition: string) => {
      const ms = l.meters('anonymous', partition, null, { write: false, search: false }, 1);
      const ok = ms.every((m) => (m.admits?.() ?? true) && m.available() >= m.cost);
      if (ok) ms.forEach((m) => m.take());
      return { ok, ms };
    };
    for (let i = 10; i < 60; i++) visit(`ip:2001:0db8:00${i}:0001::/64`);
    for (let i = 0; i < 20; i++) visit(`ip:2001:0db8:0010:00${10 + i}::/64`);
    const visitor = visit('ip:2a00:0001:0002:0003::/64');
    assert.equal(visitor.ok, true, 'the new visitor is served');
    assert.ok(visitor.ms.every((m) => m.available() > 0));
    assert.equal(visit('ip:2a00:0001:0002:0003::/64').ok, true, 'and keeps being served within the overflow limits');
    assert.equal(l.windows.anonymous.map.size <= 64 && l.prefixes.map.size <= 64, true, 'the stores stay bounded');
  } finally {
    t.cleanup();
  }
});

test('an attacker spread over more than 16 prefixes cannot exhaust a new visitor\'s overflow', async () => {
  const { t } = await setup();
  try {
    const l = ratelimit.apiLimits(t.deps);
    l.capacity(64);
    const visit = (partition: string) => {
      const ms = l.meters('anonymous', partition, null, { write: false, search: false }, 1);
      const ok = ms.every((m) => (m.admits?.() ?? true) && m.available() >= m.cost);
      if (ok) ms.forEach((m) => m.take());
      return { ok, ms };
    };
    let served = 0;
    for (let p = 0; p < 20; p++) {
      for (let n = 0; n < 400; n++) if (visit(`ip:2001:0db8:${(0x100 + p).toString(16)}:${n.toString(16)}::/64`).ok) served++;
    }
    assert.ok(served > 6000, `the attacker pushed ${served} requests through`);
    assert.equal(l.windows.anonymous.map.size, 64, 'the attacker filled the store');
    const visitor = visit('ip:2a00:0001:0002:0003::/64');
    assert.equal(visitor.ok, true, 'a visitor from an untouched prefix is served');
    assert.deepEqual(visitor.ms.map((m) => [m.name, m.quota, m.available()]), [['default', 600, 599], ['prefix', 2400, 2399]], 'served from its own windows');
    assert.ok(l.windows.anonymous.map.size <= 64 && l.prefixes.map.size <= 64 && Object.values(l.overflow as any).every((s: any) => s.map.size <= 64), 'every store stays bounded');
  } finally {
    t.cleanup();
  }
});

test('a full overflow store falls back to one metered window per class, and each class spills on its own', async () => {
  const { t } = await setup();
  try {
    const l = ratelimit.apiLimits(t.deps);
    l.capacity(1);
    const visit = (cls: ratelimit.CredentialClass, partition: string) => {
      const ms = l.meters(cls, partition, null, { write: false, search: false }, 1);
      const ok = ms.every((m) => (m.admits?.() ?? true) && m.available() >= m.cost);
      if (ok) ms.forEach((m) => m.take());
      return { ok, def: ms.find((m) => m.name === 'default')! };
    };
    for (let p = 1; p <= 8; p++) assert.equal(visit('anonymous', `ip:2001:0db8:000${p}:0001::/64`).ok, true, `visitor ${p} is served, never refused`);
    const fixed = (l as any).fallback.get('anonymous\ndefault');
    assert.ok(fixed && fixed.used >= 2, 'later visitors share one fixed window, and it is metered');
    assert.ok(Object.values(l.overflow as any).every((s: any) => s.map.size <= 2), 'overflow stores stay bounded');
    visit('pat', 'u:1');
    visit('pat', 'u:2');
    assert.equal((l.overflow as any).pat.map.size, 1, 'the pat class spills into its own overflow store');
  } finally {
    t.cleanup();
  }
});

test('an overflow window never has more quota than the window it replaces', async () => {
  const { t } = await setup();
  try {
    const l = ratelimit.apiLimits(t.deps);
    l.capacity(1);
    l.meters('anonymous', 'ip:2001:0db8:0001:0001::/64', null, { write: false, search: false }, 1).forEach((m) => m.take());
    const spilled = l.meters('anonymous', 'ip:2001:0db8:0002:0001::/64', null, { write: false, search: false }, 1);
    assert.deepEqual(spilled.map((m) => [m.name, m.quota]), [['default', 600], ['prefix', 2400]]);
  } finally {
    t.cleanup();
  }
});

test('minting more keys buys no more partitions: windows are per owner', async () => {
  const { t, user } = await setup();
  try {
    const l = ratelimit.apiLimits(t.deps);
    l.policies.pat.write = { quota: 1, windowSec: 60 };
    const keys = [1, 2, 3, 4].map(() => t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] }));
    assert.equal((await call(t.app, 'POST', '/rl/rows', keys[0])).status, 201);
    for (const key of keys.slice(1)) assert.equal((await call(t.app, 'POST', '/rl/rows', key)).status, 429, 'a second key shares the spent window');
    assert.equal(l.windows.pat.map.size, 2);
  } finally {
    t.cleanup();
  }
});

test('a legacy token gets its own partition, separate from its owner session', async () => {
  const { t, admin, workspace } = await setup();
  try {
    const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
    const limiter = ratelimit.apiLimits(t.deps);
    limiter.policies.pat.write = { quota: 1, windowSec: 60 };
    const thread = (await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 't', content: 'x' })).json.thread;
    const script = t.client();
    script.bearer = legacy;
    assert.equal((await script.post(`/threads/${thread.id}/comments`, { content: 'a' })).status, 201);
    const refused = await script.post(`/threads/${thread.id}/comments`, { content: 'b' });
    assert.equal(refused.status, 429);
    assert.equal(refused.json.error.code, 'rate_limited');
    assert.equal((await admin.post(`/threads/${thread.id}/comments`, { content: 'c' })).status, 201);
  } finally {
    t.cleanup();
  }
});
