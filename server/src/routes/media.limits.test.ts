import { serve } from '@hono/node-server';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { proxyNet, type Transport } from '../services/image-proxy.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { proxyLimits, proxyLimitsFor } from './media.ts';

// Upstream answers come from fakes and the server listens on 127.0.0.1 only, so nothing leaves the machine.

const MB = 1024 * 1024;
const big = (size: number) => {
  const b = Buffer.alloc(size);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b);
  return b;
};

let t: ReturnType<typeof makeTestApp>;
let fetched: string[];
let image: Buffer;
let hung: (() => void)[];
const saved = { net: { ...proxyNet }, limits: { ...proxyLimits } };

const transport: Transport = async ({ url }) => {
  fetched.push(url.href);
  if (url.pathname.startsWith('/hang')) {
    await new Promise<void>((resolve) => hung.push(resolve));
    throw new Error('connect ECONNRESET');
  }
  const body = image;
  return {
    status: 200,
    headers: { 'content-type': 'image/png' },
    body: (async function* () {
      for (let i = 0; i < body.length; i += MB) yield body.subarray(i, i + MB);
    })(),
    destroy: () => {},
  };
};

beforeEach(() => {
  t = makeTestApp();
  fetched = [];
  hung = [];
  image = big(MB);
  Object.assign(proxyNet, { lookup: async () => [{ address: '93.184.215.14', family: 4 }], transport, timeoutMs: 10_000 });
});
afterEach(() => {
  for (const h of hung) h();
  Object.assign(proxyNet, saved.net);
  Object.assign(proxyLimits, saved.limits);
  t.cleanup();
});

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
// A few turns of the event loop, for asserting that something did not happen.
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const path = (url: string) => '/api/v1/media/proxy?url=' + encodeURIComponent(url);

// A client that reads the status line and then stops reading, as a stalled reader would.
async function listen() {
  const server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: t.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s as Server)) as Server;
  });
  const port = (server.address() as net.AddressInfo).port;
  const sockets: net.Socket[] = [];
  const stall = (token: string, url: string) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`GET ${path(url)} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n\r\n`);
    });
    const r = { socket: s, status: '', closed: false, bytes: 0 };
    s.on('data', (d) => {
      r.bytes += d.length;
      if (r.status) return;
      r.status = d.toString('latin1', 9, 12);
      s.pause();
    });
    s.on('error', () => {});
    s.on('close', () => void (r.closed = true));
    sockets.push(s);
    return r;
  };
  const close = () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    server.close();
  };
  return { stall, close };
}

test('an answer nobody reads keeps its turn, and reading it to the end or dropping it gives the turn back', async () => {
  const { admin } = await setupAdmin(t);
  const get = (url: string) => admin.req('GET', '/media/proxy?url=' + encodeURIComponent(url));
  const unread = await Promise.all(Array.from({ length: 6 }, (_, i) => get('https://img.example/' + i)));
  assert.deepEqual(unread.map((r) => r.status), Array(6).fill(200));
  const waiting = get('https://img.example/seventh');
  await settle();
  assert.equal(fetched.length, 6, 'the seventh waits while six answers sit unread');
  assert.equal(proxyLimitsFor(t.deps).bytes.held, 6 * MB, 'the unread answers count as held');
  assert.equal((await unread[0]!.res.arrayBuffer()).byteLength, MB);
  const seventh = await waiting;
  assert.equal(seventh.status, 200, 'reading one to the end frees its turn');
  const eighth = get('https://img.example/eighth');
  await settle();
  assert.equal(fetched.length, 7);
  await unread[1]!.res.body!.cancel();
  assert.equal((await eighth).status, 200, 'dropping one frees its turn');
});

test('an answer still unread at the send deadline is cut off and its turn comes back', async () => {
  proxyLimits.sendDeadlineMs = 200;
  const { admin } = await setupAdmin(t);
  const get = (url: string) => admin.req('GET', '/media/proxy?url=' + encodeURIComponent(url));
  const unread = await Promise.all(Array.from({ length: 6 }, (_, i) => get('https://img.example/' + i)));
  const started = Date.now();
  const seventh = await get('https://img.example/seventh');
  assert.equal(seventh.status, 200);
  assert.ok(Date.now() - started >= 150, 'not before the deadline');
  await assert.rejects(unread[0]!.res.arrayBuffer(), /took too long/);
});

test('the proxy refuses with busy once the bytes it holds would pass the cap, and takes them back as answers finish', async () => {
  image = big(4 * MB);
  proxyLimits.heldBytes = 10 * MB;
  const { admin } = await setupAdmin(t);
  const get = (url: string) => admin.req('GET', '/media/proxy?url=' + encodeURIComponent(url));
  const [a, b] = [await get('https://img.example/a'), await get('https://img.example/b')];
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const c = await get('https://img.example/c');
  assert.equal(c.status, 503);
  assert.equal(c.json.code, 'busy');
  assert.ok(c.res.headers.get('retry-after'));
  assert.equal(proxyLimitsFor(t.deps).bytes.held, 8 * MB, 'the refused fetch gave its bytes back');
  await a.res.arrayBuffer();
  assert.equal(proxyLimitsFor(t.deps).bytes.held, 4 * MB);
  assert.equal((await get('https://img.example/d')).status, 200);
});

test('over a real connection, stalled readers hold their turns and a reader that goes away gives its turn back', async () => {
  image = big(10 * MB);
  proxyLimits.personBytes = 128 * MB;
  const { token } = await setupAdmin(t);
  const srv = await listen();
  try {
    const readers = Array.from({ length: 12 }, (_, i) => srv.stall(token, 'https://img.example/' + i));
    await until('six answers', () => readers.filter((r) => r.status === '200').length >= 6);
    await new Promise((r) => setTimeout(r, 200));
    // An answer small enough for the socket buffers is sent in full and frees its turn; the rest wait.
    assert.ok(fetched.length < 12, `${fetched.length} of 12 fetched while their readers stall`);
    for (const r of readers) r.socket.destroy();
    await until('every turn back', () => fetched.length === 12 && proxyLimitsFor(t.deps).slots.active === 0);
    await until('every byte back', () => proxyLimitsFor(t.deps).bytes.held === 0);
  } finally {
    srv.close();
  }
});

test('an answer read to the end frees its turn and bytes, and HEAD holds nothing', async () => {
  const { admin } = await setupAdmin(t);
  for (let i = 0; i < 8; i++) {
    const r = await admin.req('GET', '/media/proxy?url=' + encodeURIComponent('https://img.example/' + i));
    assert.equal(r.status, 200);
    assert.equal((await r.res.arrayBuffer()).byteLength, MB);
  }
  for (let i = 0; i < 8; i++) {
    const r = await admin.req('HEAD', '/media/proxy?url=' + encodeURIComponent('https://img.example/h' + i));
    assert.equal(r.status, 200);
    assert.equal(r.res.headers.get('content-length'), String(MB));
  }
  const l = proxyLimitsFor(t.deps);
  assert.equal(l.bytes.held, 0);
  assert.equal(l.slots.active, 0);
  assert.equal(l.people.map.size, 0);
  assert.equal(fetched.length, 16);
});

async function makeAgent(admin: Awaited<ReturnType<typeof setupAdmin>>['admin'], ws: number, name: string) {
  const res = await admin.post(`/workspaces/${ws}/agents`, { name });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const id = res.json.agent.id as number;
  const token = issueCredential(t.db, { userId: id, kind: 'agk', scopes: ['files:read'], workspaceId: ws }).token;
  return (url: string) => t.app.request(path(url), { headers: { authorization: 'Bearer ' + token } });
}

test("an agent spends its owner's turns and allowance, so more agents buy no more of the proxy", async () => {
  const { admin, workspace } = await setupAdmin(t);
  const agents = [await makeAgent(admin, workspace.id, 'Bot one'), await makeAgent(admin, workspace.id, 'Bot two')];
  const held = Array.from({ length: 6 }, (_, i) => admin.req('GET', '/media/proxy?url=' + encodeURIComponent('https://img.example/hang' + i)));
  await until('six fetches', () => fetched.length === 6);
  const waiting = agents.map((get, i) => get('https://img.example/agent' + i));
  await settle();
  assert.equal(fetched.length, 6, "the owner's agents wait for the owner's turns");
  for (const h of hung.splice(0)) h();
  assert.deepEqual((await Promise.all(held)).map((r) => r.status), Array(6).fill(502));
  for (const r of await Promise.all(waiting)) {
    assert.equal(r.status, 200);
    await r.arrayBuffer();
  }

  // The allowance is the owner's too: spent by the owner, the agents have none left.
  const bucket = proxyLimitsFor(t.deps).bucket;
  const frozen = Date.now();
  bucket.now = () => frozen;
  for (let i = 0; i < 240; i++) await admin.req('GET', '/media/proxy?url=' + encodeURIComponent('https://img.example:1/'));
  assert.equal((await admin.req('GET', '/media/proxy?url=' + encodeURIComponent('https://img.example:1/'))).status, 429);
  for (const get of agents) assert.equal((await get('https://img.example/x')).status, 429);
});

test('unread answers hold only their person: the shared fetch turns come back as soon as each fetch is done', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const people = [admin];
  for (const e of ['m1@example.com', 'm2@example.com', 'm3@example.com']) people.push((await inviteUser(t, admin, workspace.id, e)).client);
  const get = (c: typeof admin, url: string) => c.req('GET', '/media/proxy?url=' + encodeURIComponent(url));
  // Three people each leave six answers unread: eighteen, more than the sixteen shared turns.
  const unread = await Promise.all(people.slice(0, 3).flatMap((c, p) => Array.from({ length: 6 }, (_, i) => get(c, `https://img.example/${p}-${i}`))));
  assert.deepEqual(unread.map((r) => r.status), Array(18).fill(200));
  const l = proxyLimitsFor(t.deps);
  assert.equal(l.slots.active, 0, 'no shared turn is held while the answers wait for their readers');
  assert.equal(l.bytes.held, 18 * MB);
  const fourth = await get(people[3]!, 'https://img.example/fourth');
  assert.equal(fourth.status, 200, 'a fourth person goes straight through');
  await fourth.res.arrayBuffer();
  for (const r of unread) await r.res.body!.cancel();
  assert.equal(l.bytes.held, 0);
  assert.equal(l.personBytes.map.size, 0);
});

test("a person's held bytes have their own cap below the shared one, so one person's unread answers leave room for others", async () => {
  image = big(8 * MB);
  const { admin, workspace } = await setupAdmin(t);
  const { client: member } = await inviteUser(t, admin, workspace.id, 'm@example.com');
  const get = (c: typeof admin, url: string) => c.req('GET', '/media/proxy?url=' + encodeURIComponent(url));
  const unread = [];
  for (let i = 0; i < 4; i++) unread.push(await get(admin, 'https://img.example/' + i));
  assert.deepEqual(unread.map((r) => r.status), Array(4).fill(200));
  const over = await get(admin, 'https://img.example/fifth');
  assert.equal(over.status, 503, 'the fifth 8 MB answer would pass the 32 MB personal cap');
  assert.equal(over.json.code, 'busy');
  const other = await get(member, 'https://img.example/other');
  assert.equal(other.status, 200, 'someone else still has room');
  await other.res.arrayBuffer();
  await unread[0]!.res.arrayBuffer();
  const again = await get(admin, 'https://img.example/sixth');
  assert.equal(again.status, 200, 'reading one makes room again');
  await again.res.arrayBuffer();
});

test('a reader that stops taking pieces is cut off after the idle wait, well before the whole-answer deadline', async () => {
  image = big(2 * MB);
  proxyLimits.sendIdleMs = 150;
  const { admin } = await setupAdmin(t);
  const r = await admin.req('GET', '/media/proxy?url=' + encodeURIComponent('https://img.example/slow'));
  assert.equal(r.status, 200);
  const reader = r.res.body!.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0);
  await new Promise((res) => setTimeout(res, 100));
  assert.ok((await reader.read()).value, 'a reader within the idle wait keeps going');
  const stopped = Date.now();
  await until('the bytes back', () => proxyLimitsFor(t.deps).bytes.held === 0);
  assert.ok(Date.now() - stopped >= 100, 'not before the idle wait');
  assert.ok(Date.now() - stopped < 5000);
  await assert.rejects(reader.read(), /took too long/);
  assert.equal(proxyLimitsFor(t.deps).people.map.size, 0, "the person's turn came back");
});

test("membership doesn't change the limits: two people in one workspace each get their own six fetches", async () => {
  const { admin, workspace } = await setupAdmin(t);
  const { client: member } = await inviteUser(t, admin, workspace.id, 'm@example.com');
  for (const name of ['Second', 'Third']) assert.equal((await admin.post('/workspaces', { name })).status, 201);
  const req = (c: typeof admin, url: string) => c.req('GET', '/media/proxy?url=' + encodeURIComponent(url));
  const held = [
    ...Array.from({ length: 6 }, (_, i) => req(admin, 'https://img.example/hang-a' + i)),
    ...Array.from({ length: 6 }, (_, i) => req(member, 'https://img.example/hang-m' + i)),
  ];
  await until('twelve fetches', () => fetched.length === 12);
  await settle();
  assert.equal(fetched.length, 12);
  for (const h of hung.splice(0)) h();
  assert.deepEqual((await Promise.all(held)).map((r) => r.status), Array(12).fill(502));
});
