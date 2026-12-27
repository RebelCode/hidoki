import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureWebhooks, insertEndpoint } from '../services/webhook-delivery.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const PUBLIC = async () => [{ address: '93.184.215.14', family: 4 }];
const body = (n: number) => ({ url: `https://hooks.example.com/${n}`, types: ['thread.created'] });

// Each endpoint adds a delivery row to every matching event's transaction, so the count is capped.
test('one owner gets at most 10 endpoints in a workspace', async () => {
  const t = makeTestApp();
  try {
    configureWebhooks(t.db, { lookup: PUBLIC });
    const w = await world(t);
    const url = `/workspaces/${w.ws}/webhook-endpoints`;
    for (let i = 0; i < 10; i++) assert.equal((await w.bob.post(url, body(i))).status, 201, `endpoint ${i}`);
    const over = await w.bob.post(url, body(10));
    assert.equal(over.status, 409);
    assert.equal((await w.cara.post(url, body(0))).status, 201, "another member isn't held back");
  } finally {
    t.cleanup();
  }
});

test('a workspace gets at most 100 endpoints', async () => {
  const t = makeTestApp();
  try {
    configureWebhooks(t.db, { lookup: PUBLIC });
    const w = await world(t);
    const owners = [w.ids.admin, w.ids.bob, w.ids.cara, w.ids.guest];
    for (let i = 0; i < 95; i++) {
      const owner = owners[i % owners.length]!;
      insertEndpoint(t.db, t.config, { workspaceId: w.ws, ownerUserId: owner, url: `https://hooks.example.com/seed${i}`, types: ['thread.created'], createdBy: owner, reach: { scopes: [], channelIds: null } });
    }
    const url = `/workspaces/${w.ws}/webhook-endpoints`;
    for (let i = 0; i < 8; i++) assert.equal((await w.dan.post(url, body(i))).status, i < 5 ? 201 : 409, `endpoint ${i}`);
    const total = t.db.prepare('SELECT count(*) AS n FROM webhook_endpoints WHERE workspace_id = ?').get(w.ws) as { n: number };
    assert.equal(total.n, 100);
  } finally {
    t.cleanup();
  }
});
