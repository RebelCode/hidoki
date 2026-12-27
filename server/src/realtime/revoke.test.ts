import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { startServer } from '../server.ts';
import { createPasswordReset } from '../services/users.ts';
import { Client, TEST_SETUP_CODE, testConfig } from '../testing.ts';

// P2's revocation paths close the credential's sockets and event streams at once, not on the next sweep.

let srv: Awaited<ReturnType<typeof startServer>>;
let base: string;
const config = testConfig({ port: 0 });
const PASSWORD = 'correct horse';

before(async () => {
  srv = await startServer(config, { hostname: '127.0.0.1' });
  base = `http://127.0.0.1:${srv.port}`;
  // The 30-second sweep must not be what closes anything here.
  srv.hub.sweep = () => {};
});
after(async () => {
  await srv.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});

const http = () => new Client({ request: (url, init) => fetch(base + url, init) });

async function socket(token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/v1/ws`);
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  const ready = new Promise<void>((resolve) => ws.on('message', (raw) => JSON.parse(String(raw)).type === 'ready' && resolve()));
  ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  await ready;
  return { ws, closed };
}

async function stream(token: string, wsId: number) {
  const res = await fetch(`${base}/api/v1/workspaces/${wsId}/events/stream`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const ended = (async () => {
    for (;;) if ((await reader.read()).done) return true;
  })();
  return { ended };
}

const within = <T>(p: Promise<T>, ms = 1000) =>
  Promise.race([p, new Promise<string>((r) => setTimeout(() => r('still open'), ms).unref())]);

async function both(token: string, wsId: number) {
  const s = await socket(token);
  const e = await stream(token, wsId);
  return { s, e };
}

async function assertClosed(c: Awaited<ReturnType<typeof both>>, label: string) {
  assert.equal(await within(c.s.closed), 4001, `${label}: socket`);
  assert.equal(await within(c.e.ended), true, `${label}: stream`);
}

let admin: Client;
let userId: number;
let wsId: number;
let sessionToken: string;

test('setup', async () => {
  admin = http();
  const res = await admin.post('/setup', { name: 'Ada', email: 'revoke@example.com', password: PASSWORD, workspaceName: 'Acme', setupCode: TEST_SETUP_CODE });
  assert.equal(res.status, 201);
  userId = res.json.user.id;
  wsId = res.json.workspace.id;
  sessionToken = res.json.token;
});

const createPat = async () => {
  const res = await admin.post('/me/credentials', { name: 'feed', scopes: ['events:read', 'threads:read'] });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return { id: res.json.credential.id as number, token: res.json.token as string };
};

test('revoking a credential closes its socket and stream at once', async () => {
  const pat = await createPat();
  const kept = await createPat();
  const c = await both(pat.token, wsId);
  const k = await both(kept.token, wsId);
  assert.equal((await admin.del(`/me/credentials/${pat.id}`)).status, 200);
  await assertClosed(c, 'revoked');
  assert.equal(await within(k.s.closed, 100), 'still open');
  assert.equal(await within(k.e.ended, 100), 'still open');
  k.s.ws.close();
});

test('rotating a token closes the old token\'s socket and stream at once', async () => {
  const pat = await createPat();
  const c = await both(pat.token, wsId);
  const rotated = await admin.post(`/me/credentials/${pat.id}/rotate`, {});
  assert.ok(rotated.status < 300, JSON.stringify(rotated.json));
  await assertClosed(c, 'rotated');
});

test('signing out closes that session\'s socket and stream at once', async () => {
  const other = http();
  const login = await other.post('/auth/login', { email: 'revoke@example.com', password: PASSWORD });
  assert.equal(login.status, 200);
  const c = await both(login.json.token, wsId);
  assert.equal((await other.post('/auth/logout')).status, 200);
  await assertClosed(c, 'signed out');
});

test('a password reset closes every socket and stream of the user at once', async () => {
  const pat = await createPat();
  const viaPat = await both(pat.token, wsId);
  const viaSession = await both(sessionToken, wsId);
  const link = createPasswordReset(srv.db, config.publicUrl, userId);
  const token = link.split('/reset/')[1]!;
  const res = await http().post('/auth/password-reset/confirm', { token, password: 'a brand new password' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  await assertClosed(viaPat, 'reset (pat)');
  await assertClosed(viaSession, 'reset (session)');
});
