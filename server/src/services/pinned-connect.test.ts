import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { mock, test } from 'node:test';
import { configureOAuth, loadClient } from '../auth/oauth.ts';
import { openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { postPinned } from './ssrf.ts';

// Runs body in its own process, where every TCP connect is refused by the system call itself, as it
// is for an address the machine has no route to. Only the call under Node's own net code is replaced,
// so nothing reaches a network and an error nobody handles ends that process, not this one.
function unreachable(body: string) {
  const script = `
    import net from 'node:net';
    import os from 'node:os';
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const tcp = listener._handle.constructor.prototype;
    listener.close();
    let connects = 0;
    tcp.connect = tcp.connect6 = () => (connects++, -os.constants.errno.ENETUNREACH);
    const v4 = { address: '93.184.215.14', family: 4 };
    const v6 = { address: '2606:4700:4700::1111', family: 6 };
    const outcome = (p) => p.then((v) => 'answered ' + JSON.stringify(v), (e) => 'refused ' + (e.status ?? e.code ?? e.message));
    const run = async () => { ${body} };
    const outcomes = await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ outcomes, connects }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, `the process ended: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!) as { outcomes: string[]; connects: number };
}

test('an image whose host is unreachable is a 502', () => {
  const r = unreachable(`
    const { fetchProxiedImage, proxyNet } = await import('./services/image-proxy.ts');
    const get = (pin) => outcome(fetchProxiedImage('https://img.example/a.png', { ...proxyNet, lookup: async () => [pin] }));
    return [await get(v4), await get(v6)];
  `);
  assert.deepEqual(r, { outcomes: ['refused 502', 'refused 502'], connects: 2 });
});

test('a link whose host is unreachable has no preview', () => {
  const r = unreachable(`
    const { fetchPreview, previewNet } = await import('./services/link-preview.ts');
    const get = (url, pin) => outcome(fetchPreview(url, { allowHttp: true }, { ...previewNet, lookup: async () => [pin] }));
    return [await get('https://page.example/', v4), await get('http://page.example/', v6)];
  `);
  assert.deepEqual(r, { outcomes: Array(2).fill('answered {"status":"error"}'), connects: 2 });
});

test('a webhook whose host is unreachable is a failed send', () => {
  const r = unreachable(`
    const { postPinned } = await import('./services/ssrf.ts');
    const send = (url, pin) => outcome(postPinned(new URL(url), pin, '{}', {}, 2000));
    return [await send('https://hooks.example/', v4), await send('http://hooks.example/', v6)];
  `);
  assert.deepEqual(r, { outcomes: Array(2).fill('refused ENETUNREACH'), connects: 2 });
});

test('an OAuth client whose host is unreachable is refused', () => {
  const r = unreachable(`
    const { configureOAuth, loadClient } = await import('./auth/oauth.ts');
    const { openDb } = await import('./db/db.ts');
    const { migrate } = await import('./db/migrate.ts');
    const db = openDb(':memory:');
    migrate(db);
    configureOAuth(db, { lookup: async () => [v6] });
    return [await outcome(loadClient(db, 'https://client.example/app.json'))];
  `);
  assert.deepEqual(r, { outcomes: ['refused 400'], connects: 1 });
});

test('a Twist file whose host is unreachable is a failed download', () => {
  const r = unreachable(`
    const { safeDownload } = await import('./importers/twist/download.ts');
    const get = (pin) => outcome(safeDownload('https://files.example/a', { resolve: async () => [pin.address] }));
    return [await get(v4), await get(v6)];
  `);
  assert.deepEqual(r, { outcomes: Array(2).fill('refused ENETUNREACH'), connects: 2 });
});

test('a request given up before its address is handed over never connects', () => {
  const r = unreachable(`
    const http = (await import('node:http')).default;
    const { pinnedLookup } = await import('./services/ssrf.ts');
    const req = http.get({ hostname: 'gone.example', agent: false, lookup: pinnedLookup(v4) });
    const failed = new Promise((resolve) => req.on('error', (e) => resolve(e.message)));
    process.nextTick(() => req.destroy(new Error('given up')));
    return [await failed];
  `);
  assert.deepEqual(r, { outcomes: ['given up'], connects: 0 });
});

// Answers any request by switching to a protocol nobody asked for.
async function switching() {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => s.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n'));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port };
}

const settled = (p: Promise<unknown>) => Promise.race([
  p.then(() => 'answered', () => 'failed'),
  new Promise((r) => setTimeout(r, 3000, 'still waiting').unref()),
]);

test('a webhook host that switches protocols is a failed send, not an endless one', async () => {
  const { server, port } = await switching();
  try {
    assert.equal(await settled(postPinned(new URL(`http://hooks.invalid:${port}/`), { address: '127.0.0.1', family: 4 }, '{}', {}, 1000)), 'failed');
  } finally {
    server.close();
  }
});

test('an OAuth client host that switches protocols is refused, not waited for', async () => {
  const { server, port } = await switching();
  const db = openDb(':memory:');
  migrate(db);
  configureOAuth(db, { lookup: async () => [{ address: '93.184.215.14', family: 4 }] });
  // The document is https only, so the request goes to the local server over plain http instead.
  const get = mock.method(https, 'get', ((o: http.RequestOptions, cb: (res: http.IncomingMessage) => void) =>
    http.get({ ...o, hostname: '127.0.0.1', port, lookup: undefined }, cb)) as typeof https.get);
  try {
    assert.equal(await settled(loadClient(db, 'https://client.example/app.json')), 'failed');
    assert.equal(get.mock.callCount(), 1);
  } finally {
    get.mock.restore();
    db.close();
    server.close();
  }
});
