import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { startServer } from '../server.ts';
import { Client, TEST_SETUP_CODE, testConfig } from '../testing.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
const config = testConfig({ port: 0 });
before(async () => {
  srv = await startServer(config, { hostname: '127.0.0.1' });
});
after(async () => {
  await srv.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

const http = () => new Client({ request: (url, init) => fetch(`http://127.0.0.1:${srv.port}` + url, init) });

test('the socket of someone who blocked a person never carries that person\'s posts', async () => {
  const admin = http();
  const setup = await admin.post('/setup', { name: 'Ada', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme', setupCode: TEST_SETUP_CODE });
  const wsId = setup.json.workspace.id as number;
  const join = async (email: string) => {
    const inv = await admin.post(`/workspaces/${wsId}/invites`, { email });
    const c = http();
    const acc = await c.post(`/invites/${inv.json.link.split('/invite/')[1]}/accept`, { name: email.split('@')[0], password: 'correct horse' });
    return { c, id: acc.json.user.id as number };
  };
  const bob = await join('bob@example.com');
  const cara = await join('cara@example.com');
  const channel = (await admin.post(`/workspaces/${wsId}/channels`, { name: 'Dev', userIds: [bob.id, cara.id] })).json.channel.id as number;

  const seen: { type: string; data: any }[] = [];
  const sock = new WebSocket(`ws://127.0.0.1:${srv.port}/api/v1/ws`, { headers: { cookie: bob.c.cookie! } });
  sock.on('message', (raw) => seen.push(JSON.parse(String(raw))));
  await new Promise((r) => sock.once('open', r));
  await new Promise((r) => setTimeout(r, 100));
  const created = () => seen.filter((m) => m.type === 'thread.created').map((m) => m.data.title);
  const settle = () => new Promise((r) => setTimeout(r, 150));

  await cara.c.post(`/channels/${channel}/threads`, { title: 'before block', content: 'x' });
  await settle();
  assert.deepEqual(created(), ['before block'], 'control: the socket does receive their thread before the block');

  assert.equal((await bob.c.put(`/me/blocks/${cara.id}`)).status, 204);
  await cara.c.post(`/channels/${channel}/threads`, { title: 'after block', content: 'x' });
  await admin.post(`/channels/${channel}/threads`, { title: 'from admin', content: 'x' });
  await settle();
  assert.deepEqual(created(), ['before block', 'from admin']);

  const th = (await bob.c.post(`/channels/${channel}/threads`, { title: 'bob thread', content: 'x' })).json.thread.id;
  assert.ok((await cara.c.post(`/threads/${th}/comments`, { content: 'BLOCKED-SECRET-TEXT' })).status < 300);
  await settle();
  assert.ok(!JSON.stringify(seen).includes('BLOCKED-SECRET-TEXT'), 'thread.updated carries the blocked comment as its snippet');
  sock.close();
});
