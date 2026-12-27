import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { issueCredential } from '../auth/credentials.ts';
import { tx } from '../db/db.ts';
import { newThread, world } from '../routes/threads.testkit.ts';
import { startServer } from '../server.ts';
import { Client, testConfig, type makeTestApp } from '../testing.ts';

test('when posts change position, connected apps of the people who see them reconnect and reload, and nobody else does', async () => {
  const config = testConfig({ port: 0 });
  const srv = await startServer(config, { hostname: '127.0.0.1' });
  const t = { app: srv.app, db: srv.db, deps: srv.deps, config, client: () => new Client(srv.app) } as unknown as ReturnType<typeof makeTestApp>;
  const w = await world(t);
  const conv = (await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.cara] })).json.conversation.id as number;
  const thread = await newThread(w.bob, w.pub, { title: 'T' });
  const connect = async (userId: number, subscribe?: object, resume?: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/v1/ws`);
    const frames: any[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(String(raw))));
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
    await new Promise((r) => ws.once('open', r));
    const token = issueCredential(srv.db, { userId, kind: 'pat', scopes: ['events:read', 'threads:read', 'channels:read', 'users:read', 'messages:read'] }).token;
    ws.send(JSON.stringify({ type: 'auth', token, ...(subscribe ? { subscribe } : {}), ...(resume ? { resume } : {}) }));
    const until = async (type: string) => {
      for (let i = 0; i < 300; i++) {
        const f = frames.find((x) => x.type === type);
        if (f) return f;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('no ' + type + ': ' + frames.map((x) => x.type));
    };
    await until('ready');
    return { ws, frames, closed, until, open: () => ws.readyState === WebSocket.OPEN };
  };
  const sub = { workspaceId: w.ws };
  const plain = await connect(w.ids.cara);
  const feed = await connect(w.ids.cara, sub);
  const { cursor } = (await feed.until('subscribed')).data;
  const outsider = await connect(w.ids.dan);
  const outsiderFeed = await connect(w.ids.dan, sub);
  await outsiderFeed.until('subscribed');

  tx(srv.db, () => srv.deps.events.toConversation(conv, 'conversation.renumbered', { id: conv }));
  assert.deepEqual(await Promise.all([plain.closed, feed.closed]), [4008, 4008]);
  const again = await connect(w.ids.cara, sub, cursor);
  assert.ok(await again.until('resync'));
  assert.ok(outsider.open() && outsiderFeed.open());

  tx(srv.db, () => srv.deps.events.toThread(thread.id, 'thread.renumbered', { id: thread.id }));
  assert.deepEqual(await Promise.all([outsider.closed, outsiderFeed.closed]), [4008, 4008]);
  again.ws.terminate();
  await srv.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});
