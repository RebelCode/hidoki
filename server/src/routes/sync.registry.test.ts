import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { issueCredential } from '../auth/credentials.ts';
import { one, run } from '../db/db.ts';
import { syncPair } from '../sync/twist/testkit.ts';
import { Client } from '../testing.ts';

type Pair = Awaited<ReturnType<typeof syncPair>>;
const audited = (p: Pair, op: string) => one<{ n: number }>(p.a.db, 'SELECT count(*) AS n FROM audit_log WHERE operation_id = ?', op)!.n;
const bearer = (p: Pair, token: string) => {
  const client = new Client(p.a.app);
  client.bearer = token;
  client.csrf = false;
  return client;
};
const pat = (p: Pair, userId: number, scopes: string[], channelIds?: number[]) =>
  bearer(p, issueCredential(p.a.db, { userId, kind: 'pat', scopes, channelIds }).token);
const heldSend = (p: Pair, n: number) => {
  const outbox = run(p.a.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, status, next_at, created_at) VALUES (?, 'comment', ?, 'create', 'paused', 0, 0)",
    p.ws, 60000 + n).lastInsertRowid;
  return Number(run(p.a.db, `INSERT INTO twist_sends (workspace_id, outbox_id, correlation, kind, local_id, endpoint, container_id, content, status, created_at)
    VALUES (?, ?, ?, 'comment', ?, 'comments/add', 1, 'held', 'quarantined', 0)`, p.ws, outbox, `held-${n}`, 60000 + n).lastInsertRowid);
};

test('Twist sync admin routes take apps:admin, refuse channel-limited credentials, and keep connecting to sessions', async () => {
  const p = await syncPair();
  try {
    const base = `/workspaces/${p.ws}/sync/twist`;
    const admin = pat(p, p.A.user.id, ['apps:admin']);
    const read = await admin.get(base);
    assert.equal(read.status, 200, JSON.stringify(read.json));
    assert.equal(read.json.settings.enabled, true);
    const scope = await admin.put(`${base}/scope`, { channelIds: [p.chA.id], dms: true });
    assert.equal(scope.status, 200, JSON.stringify(scope.json));
    assert.equal(audited(p, 'setTwistSyncScope'), 1);

    const reader = pat(p, p.A.user.id, ['workspace:read']);
    assert.equal((await reader.get(base)).status, 403);
    assert.equal((await reader.put(`${base}/scope`, { channelIds: [], dms: false })).status, 403);
    assert.equal((await reader.get(`${base}/me`)).status, 200, 'your own connection reads with workspace:read');

    const fenced = pat(p, p.A.user.id, ['apps:admin'], [p.chA.id]);
    assert.equal((await fenced.get(base)).status, 403);
    assert.equal((await fenced.post(`${base}/disable`)).status, 403);
    assert.equal(one<{ enabled: number }>(p.a.db, 'SELECT enabled FROM twist_sync WHERE workspace_id = ?', p.ws)!.enabled, 1);

    assert.equal((await admin.post(`${base}/connect`)).status, 403, 'connecting an account takes a session');
    assert.equal((await admin.del(`${base}/me`)).status, 403);

    const member = await p.benA.client.get(base);
    assert.equal(member.status, 403, 'a member who is not an admin');
  } finally {
    await p.engine.stop();
    p.cleanup();
  }
});

test('unversioned sessions keep the old Twist sync shapes; a versioned caller gets problem+json', async () => {
  const p = await syncPair();
  try {
    const base = `/workspaces/${p.ws}/sync/twist`;
    const view = await p.A.admin.get(base);
    assert.equal(view.status, 200);
    assert.deepEqual(Object.keys(view.json).sort(), ['settings', 'status']);
    const denied = await p.benA.client.get(base);
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'forbidden');
    const bad = await p.A.admin.put(`${base}/scope`, { channelIds: 'all', dms: true });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'validation_error');
    const log = await p.A.admin.get(`${base}/log?limit=1`);
    assert.ok(Array.isArray(log.json.entries));

    const versioned = await p.benA.client.req('GET', base, undefined, { [VERSION_HEADER]: CURRENT_VERSION });
    assert.equal(versioned.status, 403);
    assert.match(versioned.res.headers.get('content-type') ?? '', /problem\+json/);
  } finally {
    await p.engine.stop();
    p.cleanup();
  }
});

test('each Twist sync request writes one audit row; the Twist calls go to the fake and the setup writes stay out of it', async () => {
  const calls: string[] = [];
  const p = await syncPair({ hook: (path, _init, send) => (calls.push(path), send()) });
  try {
    const base = `/workspaces/${p.ws}/sync/twist`;
    const ran = await p.A.admin.post(`${base}/run`);
    assert.equal(ran.status, 200, JSON.stringify(ran.json));
    assert.equal(ran.json.cycle.ok, true);
    assert.ok(calls.length > 0, 'the cycle reached the fake Twist');
    assert.equal(audited(p, 'runTwistSync'), 1);

    assert.equal((await p.A.admin.post(`${base}/disable`)).status, 200);
    assert.equal((await p.A.admin.post(`${base}/enable`)).status, 200);
    assert.equal(audited(p, 'disableTwistSync'), 1);
    assert.equal(audited(p, 'enableTwistSync'), 1);

    const send = heldSend(p, 1);
    const dropped = await p.A.admin.post(`${base}/quarantine/${send}`, { action: 'drop' });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
    assert.equal(audited(p, 'decideTwistQuarantine'), 1);
    assert.equal((await p.A.admin.post(`${base}/quarantine/${send}`, { action: 'drop' })).status, 404);

    // A decision that fails inside the write leaves no row and hands the send back for review.
    const other = heldSend(p, 2);
    const failed = await p.A.admin.post(`${base}/quarantine/${other}`, { action: 'bind' });
    assert.equal(failed.status, 400);
    assert.equal(audited(p, 'decideTwistQuarantine'), 1);
    assert.equal(one<{ status: string }>(p.a.db, 'SELECT status FROM twist_sends WHERE id = ?', other)!.status, 'quarantined');
  } finally {
    await p.engine.stop();
    p.cleanup();
  }
});

test('the OAuth callback stays open to the returning browser, checks its session and audits the connection', async () => {
  const p = await syncPair();
  try {
    await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'cid', clientSecret: 'csecret' });
    p.engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.host !== 'twist.test') throw new Error('network blocked');
      if (url.pathname === '/oauth/access_token') return Response.json({ access_token: p.benToken });
      if (url.pathname === '/oauth/revoke') return new Response('{}');
      return p.b.app.request(url.pathname + url.search, init);
    }) as typeof fetch;
    const state = async () => new URL((await p.benA.client.post(`/workspaces/${p.ws}/sync/twist/connect`)).json.url).searchParams.get('state')!;

    const anonymous = await new Client(p.a.app).get('/sync/twist/oauth/callback?code=x&state=' + (await state()));
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.json.error.code, 'unauthorized');

    const back = await p.benA.client.get('/sync/twist/oauth/callback?code=good&state=' + (await state()));
    assert.equal(back.status, 302);
    assert.match(back.res.headers.get('location')!, /connected=1/);
    const rows = p.a.db.prepare("SELECT actor_user_id, status FROM audit_log WHERE operation_id = 'completeTwistConnection'").all() as { actor_user_id: number; status: string }[];
    assert.deepEqual(rows.map((r) => [r.actor_user_id, r.status]), [[p.benA.user.id, 'ok']]);
    assert.equal(audited(p, 'connectTwist'), 2, 'each connect start is audited');

    const gone = await p.benA.client.del(`/workspaces/${p.ws}/sync/twist/me`);
    assert.equal(gone.status, 200);
    assert.equal(audited(p, 'disconnectTwist'), 1);
  } finally {
    await p.engine.stop();
    p.cleanup();
  }
});

test('the Twist webhook still checks its secret and stays outside the audit log', async () => {
  const p = await syncPair();
  try {
    const before = one<{ n: number }>(p.a.db, 'SELECT count(*) AS n FROM audit_log')!.n;
    const post = (secret: string) => p.a.app.request(`/api/v1/sync/twist/hook/${secret}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ thread_id: 41, id: 42 }),
    });
    assert.equal((await post('x'.repeat(32))).status, 404);
    const ok = await post('h'.repeat(32));
    assert.equal(ok.status, 200);
    assert.ok(p.engine.dirtySet(p.ws).threads.has(41));
    assert.equal(one<{ n: number }>(p.a.db, 'SELECT count(*) AS n FROM audit_log')!.n, before);
  } finally {
    await p.engine.stop();
    p.cleanup();
  }
});
