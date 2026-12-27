import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { tx } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { emitWebhookEvent, registerOutgoingWebhooks } from './outgoing-webhooks.ts';
import { deliverPush } from './push.ts';

// Push and legacy outgoing webhooks are outbound I/O: they start once the write commits, and never
// for a write that rolled back.

let server: Server;
let base: string;
const hits: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(req.url ?? '');
      res.statusCode = 200;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));

const settle = () => new Promise((r) => setTimeout(r, 150));
const rolledBack = (db: Parameters<typeof tx>[0], fn: () => void) =>
  assert.throws(() => tx(db, () => { fn(); throw new Error('commit failed'); }), /commit failed/);

test('push is sent after the commit, and not at all when the write rolls back', async () => {
  const t = makeTestApp({ pushRelayUrl: `${base}/relay` });
  try {
    const { user } = await setupAdmin(t);
    t.db.prepare("INSERT INTO push_subscriptions (id, user_id, kind, endpoint, keys, platform, created_at) VALUES (1, ?, 'relay', 'device', '{}', 'ios', 0)").run(user.id);
    hits.splice(0);
    let pending: Promise<unknown> | undefined;
    rolledBack(t.db, () => void (pending = deliverPush(t.deps, [user.id], { title: 'Never', body: 'committed', url: '/', tag: 'x' })));
    assert.deepEqual(await pending, { sent: 0, dropped: 0, failed: 0 });
    await settle();
    assert.deepEqual(hits, [], 'a rolled-back write sent a push');

    tx(t.db, () => void (pending = deliverPush(t.deps, [user.id], { title: 'Kept', body: 'committed', url: '/', tag: 'x' })));
    await pending;
    await settle();
    assert.deepEqual(hits, ['/relay']);
  } finally {
    t.cleanup();
  }
});

test('legacy outgoing webhooks fire after the commit, and not at all when the write rolls back', async () => {
  const t = makeTestApp({ allowHttpWebhooks: true });
  try {
    const { user, workspace } = await setupAdmin(t);
    const service = registerOutgoingWebhooks(t.deps, { allowPrivateNetwork: true, retryDelaysMs: [] });
    t.db.prepare('INSERT INTO outgoing_webhooks (workspace_id, target_url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0)')
      .run(workspace.id, `${base}/hook`, JSON.stringify(['thread.created']), 'plain-test-secret', user.id);
    hits.splice(0);
    const event = { event: 'thread.created' as const, workspaceId: workspace.id, channelId: workspace.defaultChannelId, data: { id: 1 } };
    rolledBack(t.db, () => emitWebhookEvent(t.db, event));
    await service.idle();
    await settle();
    assert.deepEqual(hits, [], 'a rolled-back write reached the webhook receiver');

    tx(t.db, () => emitWebhookEvent(t.db, event));
    await settle();
    await service.idle();
    assert.deepEqual(hits, ['/hook']);
  } finally {
    t.cleanup();
  }
});
