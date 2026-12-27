import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../app.ts';
import { issueCredential } from '../auth/credentials.ts';
import { all, now, one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import type { Mailer } from '../mailer.ts';
import { Hub } from '../realtime/hub.ts';
import { comment, newThread, world } from '../routes/threads.testkit.ts';
import { Client, makeTestApp, testConfig } from '../testing.ts';
import { prepareSetupCode } from './setup.ts';
import {
  configureWebhooks,
  createWebhookWorker,
  enqueueDelivery,
  signStandard,
  type Sender,
  type SendRequest,
} from './webhook-delivery.ts';

type T = ReturnType<typeof makeTestApp>;
type W = Awaited<ReturnType<typeof world>>;
type Delivery = { id: number; endpoint_id: number; event_id: string; status: string; attempt: number; next_attempt_at: number;
  lease_until: number | null; lease_owner: string | null; last_status: number | null; last_error: string | null };

const PUBLIC = [{ address: '93.184.215.14', family: 4 }];
const publicLookup = async () => PUBLIC;

// A faithful port of Webhook.verify from the Standard Webhooks reference library (standardwebhooks
// 1.3.0, libraries/javascript/src/index.ts): the whole "v1,<sig>" token is compared, against an
// HMAC keyed with the base64-decoded secret over "id.timestamp." followed by the raw body bytes.
function referenceVerify(secret: string, payload: Buffer | string, headers: Record<string, string | string[] | undefined>) {
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
  if (key.length === 0) throw new Error("Secret can't be empty.");
  const h: Record<string, string> = {};
  for (const k of Object.keys(headers)) h[k.toLowerCase()] = String(headers[k]);
  const msgId = h['webhook-id'];
  const msgSignature = h['webhook-signature'];
  const msgTimestamp = h['webhook-timestamp'];
  if (!msgSignature || !msgId || !msgTimestamp) throw new Error('Missing required headers');
  const nowSec = Math.floor(Date.now() / 1000);
  const timestamp = parseInt(msgTimestamp, 10);
  if (Number.isNaN(timestamp)) throw new Error('Invalid Signature Headers');
  if (nowSec - timestamp > 5 * 60) throw new Error('Message timestamp too old');
  if (timestamp > nowSec + 5 * 60) throw new Error('Message timestamp too new');
  const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const toSign = Buffer.concat([Buffer.from(`${msgId}.${timestamp}.`), bytes]);
  const expected = Buffer.from(`v1,${createHmac('sha256', key).update(toSign).digest('base64')}`);
  const ok = msgSignature.split(' ').some((sig) => {
    const b = Buffer.from(sig);
    return b.length === expected.length && timingSafeEqual(b, expected);
  });
  if (!ok) throw new Error('No matching signature found');
  return bytes.length ? JSON.parse(bytes.toString()) : undefined;
}

async function setup(overrides = {}) {
  const t = makeTestApp(overrides);
  configureWebhooks(t.db, { lookup: publicLookup });
  const w = await world(t);
  return { t, w };
}

// Until agents exist (P6), an endpoint is owned by the person who creates it; bob stands in for the agent.
async function createEndpoint(w: W, body: Record<string, unknown> = {}, as: Client = w.bob) {
  const res = await as.post(`/workspaces/${w.ws}/webhook-endpoints`, {
    url: 'https://hooks.example.com/agent', types: ['comment.created', 'thread.created'], ...body,
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { id: number; secret: string; url: string; types: string[] };
}

const deliveries = (t: { db: T['db'] }, endpointId: number) =>
  all<Delivery>(t.db, 'SELECT * FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY id', endpointId);

function stubSender(t: { db: T['db'] }, answer: (req: SendRequest) => number | Promise<number> = () => 200) {
  const sent: (SendRequest & { inTx: boolean })[] = [];
  const send: Sender = async (req) => {
    sent.push({ ...req, inTx: t.db.isTransaction });
    return { status: await answer(req), headers: {} };
  };
  return { sent, send };
}

test('the signer matches the Standard Webhooks test vector', () => {
  assert.equal(
    signStandard('whsec_' + ['MfKQ9r8GKYqrTwjU', 'PD8ILPZIo2LaLaSw'].join(''), 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}'),
    'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  );
});

test('the reference verifier accepts our signature over the exact bytes sent, and only those bytes', async () => {
  const { t, w } = await setup({ allowHttpWebhooks: true });
  const got: { body: Buffer; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      got.push({ body: Buffer.concat(chunks), headers: req.headers });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    configureWebhooks(t.db, { lookup: publicLookup, allowPrivateNetwork: true });
    const port = (server.address() as AddressInfo).port;
    const ep = await createEndpoint(w, { url: `http://127.0.0.1:${port}/hook`, types: ['comment.created'] });
    assert.match(ep.secret, /^whsec_[A-Za-z0-9+/]+=*$/);
    const thread = await newThread(w.admin, w.priv);
    const c = await comment(w.admin, thread.id, { content: 'Ship it' });
    const worker = createWebhookWorker(t.deps, { allowPrivateNetwork: true });
    assert.equal(await worker.tick(), 1, 'one delivery claimed');
    assert.equal(got.length, 1, 'the receiver got one request');
    const { body, headers } = got[0]!;
    const event = one<{ id: string }>(t.db, "SELECT id FROM events WHERE type = 'comment.created' AND object_id = ?", c.id)!;
    assert.equal(headers['webhook-id'], event.id, 'webhook-id is the event id');
    assert.equal(headers['content-type'], 'application/json');
    const parsed = referenceVerify(ep.secret, body, headers);
    assert.equal(parsed.id, event.id);
    assert.equal(parsed.type, 'comment.created');
    assert.deepEqual(parsed.data.object, { object: 'comment', id: c.id, version: null });
    assert.equal(parsed.data.channelId, w.priv);
    assert.equal(parsed.workspaceId, w.ws);
    assert.ok(!body.toString().includes('Ship it'), 'thin: no content in the payload');
    // Controls: the same verifier rejects a single changed byte and a different secret.
    const tampered = Buffer.from(body);
    tampered[tampered.length - 2] ^= 1;
    assert.throws(() => referenceVerify(ep.secret, tampered, headers), /No matching signature/);
    assert.throws(() => referenceVerify('whsec_' + Buffer.alloc(24, 7).toString('base64'), body, headers), /No matching signature/);
    assert.equal(deliveries(t, ep.id)[0]!.status, 'delivered');
  } finally {
    server.close();
    t.cleanup();
  }
});

test('rotation sends two space-delimited signatures for 24 hours, then one', async () => {
  const { t, w } = await setup();
  try {
    const ep = await createEndpoint(w, { types: ['thread.created'] });
    const rotated = await w.bob.post(`/webhook-endpoints/${ep.id}/rotate-secret`, {});
    assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
    const fresh = rotated.json.secret as string;
    assert.match(fresh, /^whsec_/);
    assert.notEqual(fresh, ep.secret);
    const listed = await w.bob.get(`/workspaces/${w.ws}/webhook-endpoints`);
    assert.ok(!JSON.stringify(listed.json).includes('whsec_'), 'secrets are shown once, never listed');

    let clock = now();
    const { sent, send } = stubSender(t);
    const worker = createWebhookWorker(t.deps, { send, now: () => clock });
    await newThread(w.admin, w.pub, { title: 'During rotation' });
    assert.equal(await worker.tick(), 1);
    const sig = sent[0]!.headers['webhook-signature']!;
    const parts = sig.split(' ');
    assert.equal(parts.length, 2, sig);
    assert.ok(parts.every((p) => /^v1,[A-Za-z0-9+/]+=*$/.test(p)));
    assert.doesNotThrow(() => referenceVerify(fresh, sent[0]!.body, sent[0]!.headers));
    assert.doesNotThrow(() => referenceVerify(ep.secret, sent[0]!.body, sent[0]!.headers));
    const id = sent[0]!.headers['webhook-id']!;
    const ts = Number(sent[0]!.headers['webhook-timestamp']);
    assert.equal(parts[0], signStandard(fresh, id, ts, sent[0]!.body), 'the new secret signs first');
    assert.equal(parts[1], signStandard(ep.secret, id, ts, sent[0]!.body));

    clock = now() + 24 * 3600 + 1;
    await newThread(w.admin, w.pub, { title: 'After rotation' });
    run(t.db, 'UPDATE webhook_deliveries SET next_attempt_at = ? WHERE status = ?', clock, 'pending');
    assert.equal(await worker.tick(), 1);
    const later = sent[1]!;
    assert.equal(later.headers['webhook-signature']!.split(' ').length, 1, 'the old secret stops signing after 24 hours');
    assert.equal(later.headers['webhook-signature'], signStandard(fresh, later.headers['webhook-id']!, Number(later.headers['webhook-timestamp']), later.body));
  } finally {
    t.cleanup();
  }
});

test('enqueuing the same endpoint and event twice is a no-op', async () => {
  const { t, w } = await setup();
  try {
    const ep = await createEndpoint(w, { types: ['thread.created'] });
    await newThread(w.admin, w.pub);
    const rows = deliveries(t, ep.id);
    assert.equal(rows.length, 1, 'the event enqueued one delivery in its own transaction');
    const eventId = rows[0]!.event_id;
    assert.equal(enqueueDelivery(t.db, ep.id, eventId), false);
    assert.equal(enqueueDelivery(t.db, ep.id, eventId), false);
    assert.equal(deliveries(t, ep.id).length, 1);
    // Control: a different event does enqueue.
    const other = one<{ id: string }>(t.db, "SELECT id FROM events WHERE id != ? AND workspace_id = ? ORDER BY seq DESC LIMIT 1", eventId, w.ws)!;
    assert.equal(enqueueDelivery(t.db, ep.id, other.id), true);
    assert.equal(deliveries(t, ep.id).length, 2);
  } finally {
    t.cleanup();
  }
});

test('events the owner cannot see, or did not subscribe to, enqueue nothing', async () => {
  const { t, w } = await setup();
  try {
    // cara is in Dev but not in Secret.
    const ep = await createEndpoint(w, { types: ['thread.created'] }, w.cara);
    const hidden = await newThread(w.admin, w.priv, { title: 'Private' });
    const shown = await newThread(w.admin, w.pub, { title: 'Public' });
    await comment(w.admin, shown.id);
    const rows = deliveries(t, ep.id);
    assert.equal(rows.length, 1, `expected one delivery, got ${rows.length}`);
    const ev = one<{ object_id: number; type: string }>(t.db, 'SELECT object_id, type FROM events WHERE id = ?', rows[0]!.event_id)!;
    assert.deepEqual({ ...ev }, { object_id: shown.id, type: 'thread.created' });
    assert.ok(!rows.some((r) => one(t.db, 'SELECT 1 FROM events WHERE id = ? AND object_id = ?', r.event_id, hidden.id)));
  } finally {
    t.cleanup();
  }
});

test('a worker killed mid-lease is replaced after expiry, and the retry keeps the same webhook-id', async () => {
  const { t, w } = await setup();
  try {
    const ep = await createEndpoint(w, { types: ['thread.created'] });
    await newThread(w.admin, w.pub);
    const eventId = deliveries(t, ep.id)[0]!.event_id;
    let clock = now();
    const ids: string[] = [];
    let releaseA!: (n: number) => void;
    const a = createWebhookWorker(t.deps, {
      now: () => clock,
      send: async (req) => {
        ids.push(req.headers['webhook-id']!);
        return { status: await new Promise<number>((r) => (releaseA = r)), headers: {} };
      },
    });
    const b = stubSender(t);
    const workerB = createWebhookWorker(t.deps, { now: () => clock, send: b.send });
    const ticking = a.tick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ids.length, 1, 'worker A sent and then hung');
    const leased = deliveries(t, ep.id)[0]!;
    assert.ok(leased.lease_until! > clock && leased.lease_owner, 'A holds a lease');
    assert.equal(await workerB.tick(), 0, 'a live lease is not taken over');
    clock += 61;
    assert.equal(await workerB.tick(), 1, 'B claims the row once the lease expires');
    assert.equal(b.sent.length, 1);
    ids.push(b.sent[0]!.headers['webhook-id']!);
    assert.deepEqual(ids, [eventId, eventId], 'both attempts carry the event id as webhook-id');
    assert.equal(deliveries(t, ep.id)[0]!.status, 'delivered');
    releaseA(500);
    await ticking;
    const final = deliveries(t, ep.id)[0]!;
    assert.equal(final.status, 'delivered', "the dead worker's late outcome doesn't overwrite B's");
    assert.equal(final.last_status, 200);
  } finally {
    t.cleanup();
  }
});

test('an owner removed from the channel before a retry has the attempt dropped as unauthorized', async () => {
  const { t, w } = await setup();
  try {
    const ep = await createEndpoint(w, { types: ['comment.created'] });
    const thread = await newThread(w.admin, w.priv);
    await comment(w.admin, thread.id);
    let clock = now();
    const { sent, send } = stubSender(t, () => 500);
    const worker = createWebhookWorker(t.deps, { now: () => clock, send });
    assert.equal(await worker.tick(), 1);
    assert.equal(sent.length, 1, 'the first attempt went out while bob could see the channel');
    let row = deliveries(t, ep.id)[0]!;
    assert.equal(row.status, 'pending');
    assert.equal(row.attempt, 1);
    assert.equal(row.last_status, 500);
    assert.ok(row.next_attempt_at > clock, 'a retry is scheduled');
    run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, w.ids.bob);
    clock = row.next_attempt_at + 1;
    assert.equal(await worker.tick(), 1);
    assert.equal(sent.length, 1, 'no second request');
    row = deliveries(t, ep.id)[0]!;
    assert.equal(row.status, 'dropped');
    assert.equal(row.last_error, 'unauthorized');
  } finally {
    t.cleanup();
  }
});

test('http is refused unless HIDOKI_ALLOW_HTTP_WEBHOOKS is set, and private addresses are refused', async () => {
  const { t, w } = await setup();
  try {
    const url = `/workspaces/${w.ws}/webhook-endpoints`;
    const make = (u: string) => w.bob.post(url, { url: u, types: ['thread.created'] });
    const http = await make('http://hooks.example.com/agent');
    assert.equal(http.status, 422);
    assert.equal(http.json.errors[0].pointer, '/url');
    for (const u of ['https://10.1.2.3/hook', 'https://127.0.0.1/hook', 'https://[::1]/hook', 'https://169.254.169.254/latest']) {
      assert.equal((await make(u)).status, 422, u);
    }
    configureWebhooks(t.db, { lookup: async () => [{ address: '192.168.1.20', family: 4 }] });
    assert.equal((await make('https://intranet.example.com/hook')).status, 422, 'a host resolving to a private address');
    configureWebhooks(t.db, { lookup: publicLookup });
    assert.equal((await make('https://hooks.example.com/agent')).status, 201, 'control: a public https URL is accepted');
  } finally {
    t.cleanup();
  }
  const allowed = await setup({ allowHttpWebhooks: true });
  try {
    const res = await allowed.w.bob.post(`/workspaces/${allowed.w.ws}/webhook-endpoints`,
      { url: 'http://hooks.example.com/agent', types: ['thread.created'] });
    assert.equal(res.status, 201, 'http is allowed with the operator flag');
  } finally {
    allowed.t.cleanup();
  }
});

test('an attempt to a host that now resolves privately is not sent', async () => {
  const { t, w } = await setup();
  try {
    const ep = await createEndpoint(w, { types: ['thread.created'] });
    await newThread(w.admin, w.pub);
    const { sent, send } = stubSender(t);
    const worker = createWebhookWorker(t.deps, { send, lookup: async () => [{ address: '10.0.0.7', family: 4 }] });
    assert.equal(await worker.tick(), 1);
    assert.equal(sent.length, 0);
    const row = deliveries(t, ep.id)[0]!;
    assert.equal(row.attempt, 1);
    assert.match(row.last_error ?? '', /private/);
    // Control: the same worker setup with a public answer sends.
    const ok = createWebhookWorker(t.deps, { send, now: () => row.next_attempt_at + 1 });
    assert.equal(await ok.tick(), 1);
    assert.equal(sent.length, 1);
  } finally {
    t.cleanup();
  }
});

test('no send runs inside a transaction', async () => {
  const { t, w } = await setup();
  try {
    await createEndpoint(w, { types: ['thread.created', 'comment.created'] });
    const thread = await newThread(w.admin, w.pub);
    await comment(w.admin, thread.id);
    await comment(w.admin, thread.id);
    const { sent, send } = stubSender(t);
    const worker = createWebhookWorker(t.deps, { send });
    assert.equal(await worker.tick(), 3);
    assert.equal(sent.length, 3);
    assert.deepEqual(sent.map((s) => s.inTx), [false, false, false]);
    // Control: the guard fires when a transaction is open around the worker.
    await newThread(w.admin, w.pub);
    t.db.exec('BEGIN');
    try {
      await assert.rejects(worker.tick(), /inside a transaction/);
    } finally {
      t.db.exec('ROLLBACK');
    }
    assert.equal(sent.length, 3, 'nothing was sent from inside the transaction');
  } finally {
    t.cleanup();
  }
});

test('a 410 disables the endpoint and its pending deliveries stop', async () => {
  const { t, w } = await setup();
  try {
    const ep = await createEndpoint(w, { types: ['thread.created'] });
    await newThread(w.admin, w.pub);
    const { sent, send } = stubSender(t, () => 410);
    const worker = createWebhookWorker(t.deps, { send });
    assert.equal(await worker.tick(), 1);
    assert.equal(one<{ status: string }>(t.db, 'SELECT status FROM webhook_endpoints WHERE id = ?', ep.id)!.status, 'disabled');
    await newThread(w.admin, w.pub);
    assert.equal(deliveries(t, ep.id).length, 1, 'a disabled endpoint enqueues nothing new');
    assert.equal(sent.length, 1);
  } finally {
    t.cleanup();
  }
});

test('deliveries survive a restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'webhooks-'));
  const file = path.join(dir, 'app.db');
  const config = testConfig({ secretKey: Buffer.alloc(32, 9).toString('base64') });
  const mailer: Mailer = { enabled: false, send: async () => {} };
  const boot = () => {
    const db = openDb(file);
    migrate(db);
    prepareSetupCode(db, config.setupCode);
    const { app, deps } = createApp({ db, config, hub: new Hub(db), mailer });
    configureWebhooks(db, { lookup: publicLookup });
    return { db, app, deps, client: () => new Client(app), cleanup: () => db.close() };
  };
  try {
    const first = boot();
    const w = await world(first as never);
    const ep = await createEndpoint(w, { types: ['thread.created'] });
    await newThread(w.admin, w.pub);
    assert.equal(deliveries(first, ep.id)[0]!.status, 'pending');
    first.db.close();

    const second = boot();
    try {
      const { sent, send } = stubSender(second);
      const worker = createWebhookWorker(second.deps, { send });
      assert.equal(await worker.tick(), 1);
      assert.equal(sent.length, 1);
      assert.doesNotThrow(() => referenceVerify(ep.secret, sent[0]!.body, sent[0]!.headers), 'the sealed secret opens after the restart');
      assert.equal(deliveries(second, ep.id)[0]!.status, 'delivered');
    } finally {
      second.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test("a channel-limited key's endpoint never receives events from other channels", async () => {
  const { t, w } = await setup();
  try {
    const narrow = issueCredential(t.db, {
      userId: w.ids.bob, kind: 'pat', scopes: ['agents:admin', 'events:read', 'threads:read'], channelIds: [w.pub], workspaceId: w.ws,
    }).token;
    const made = await t.app.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints`, {
      method: 'POST',
      headers: { authorization: `Bearer ${narrow}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://hooks.example.com/narrow', types: ['thread.created', 'comment.created'] }),
    });
    assert.equal(made.status, 201, await made.clone().text());
    const narrowEp = (await made.json()) as { id: number };
    // Control: bob's own session sees both channels, and so does its endpoint.
    const wide = await createEndpoint(w, { types: ['thread.created', 'comment.created'] });

    const hidden = await newThread(w.admin, w.priv, { title: 'Private' });
    await comment(w.admin, hidden.id);
    const shown = await newThread(w.admin, w.pub, { title: 'Public' });
    await comment(w.admin, shown.id);

    const { sent, send } = stubSender(t);
    const worker = createWebhookWorker(t.deps, { send });
    while ((await worker.tick()) > 0);
    const bodies = (url: string) => sent.filter((s) => s.url.href === url).map((s) => JSON.parse(s.body));
    const narrowGot = bodies('https://hooks.example.com/narrow');
    const wideGot = bodies('https://hooks.example.com/agent');
    assert.equal(wideGot.filter((b) => b.data.channelId === w.priv).length, 2, 'control: the unrestricted endpoint gets the private channel');
    assert.equal(narrowGot.filter((b) => b.data.channelId === w.pub).length, 2, 'the narrow endpoint gets its own channel');
    assert.deepEqual(narrowGot.filter((b) => b.data.channelId !== w.pub), [], 'nothing from outside the key\'s channel list');
    const queued = all<{ n: number }>(t.db,
      'SELECT count(*) AS n FROM webhook_deliveries d JOIN events e ON e.id = d.event_id WHERE d.endpoint_id = ? AND e.channel_id = ?', narrowEp.id, w.priv)[0]!.n;
    assert.equal(queued, 0, 'no delivery rows for other channels either');
  } finally {
    t.cleanup();
  }
});

test('creating an endpoint needs the read scope for every subscribed type', async () => {
  const { t, w } = await setup();
  try {
    const post = (token: string, types: string[]) => t.app.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://hooks.example.com/agent', types }),
    });
    const threadsOnly = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['agents:admin', 'events:read', 'threads:read'] }).token;
    const refused = await post(threadsOnly, ['thread.created', 'message.created']);
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { code: string }).code, 'insufficient_scope');
    const noEvents = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['agents:admin', 'threads:read'] }).token;
    assert.equal((await post(noEvents, ['thread.created'])).status, 403, 'events:read is needed too');
    assert.equal((await post(threadsOnly, ['thread.created', 'comment.*'])).status, 201, 'control');
  } finally {
    t.cleanup();
  }
});
