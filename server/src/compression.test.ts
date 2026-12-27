import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { CURRENT_VERSION, VERSION_HEADER } from './api/versions.ts';
import { BRAND } from './brand.ts';
import { makeTestApp } from './testing.ts';
import { newThread, world } from './routes/threads.testkit.ts';

test('built files go out precompressed when the browser takes it, as they are otherwise', async () => {
  const dist = mkdtempSync(path.join(tmpdir(), 'dist-'));
  mkdirSync(path.join(dist, 'assets'));
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><div id=root></div>');
  writeFileSync(path.join(dist, 'assets', 'app-1.js'), 'raw');
  writeFileSync(path.join(dist, 'assets', 'app-1.js.br'), 'brotli');
  writeFileSync(path.join(dist, 'assets', 'app-1.js.gz'), 'gzipped');
  writeFileSync(path.join(dist, 'assets', 'small-1.js'), 'tiny');
  const t = makeTestApp({ webDistDir: dist });
  try {
    const get = (url: string, enc?: string) => t.app.request(url, { headers: enc === undefined ? {} : { 'accept-encoding': enc } });
    const br = await get('/assets/app-1.js', 'gzip, deflate, br');
    assert.equal(br.headers.get('content-encoding'), 'br');
    assert.equal(br.headers.get('content-length'), '6');
    assert.equal(br.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(br.headers.get('cache-control')!, /immutable/);
    assert.equal(br.headers.get('vary'), 'Accept-Encoding');
    assert.equal(await br.text(), 'brotli');

    const gz = await get('/assets/app-1.js', 'br;q=0, gzip');
    assert.equal(gz.headers.get('content-encoding'), 'gzip');
    assert.equal(await gz.text(), 'gzipped');

    const plain = await get('/assets/app-1.js');
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal(plain.headers.get('vary'), 'Accept-Encoding');
    assert.equal(await plain.text(), 'raw');

    const only = await get('/assets/small-1.js', 'br');
    assert.equal(only.headers.get('content-encoding'), null);
    assert.equal(only.headers.get('vary'), null);
    assert.equal(await only.text(), 'tiny');
  } finally {
    t.cleanup();
    rmSync(dist, { recursive: true, force: true });
  }
});

test('small API reads are left uncompressed, so a tiny body does not grow', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const headers = { cookie: w.admin.cookie!, 'x-requested-with': BRAND.slug, 'accept-encoding': 'gzip', [VERSION_HEADER]: CURRENT_VERSION };
    const missing = await t.app.request('/api/v1/threads/does-not-exist', { headers });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('content-encoding'), null);
    const body = await missing.text();
    assert.ok(body.length > 0 && body.length < 1024);
    assert.ok(JSON.parse(body));
  } finally {
    t.cleanup();
  }
});

test('API reads are gzipped for a client that accepts it; reads with an ETag and writes are not', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const long = 'Shipping on Friday after the last review. '.repeat(60);
    const thread = await newThread(w.admin, w.pub, { content: long });
    const send = (method: string, url: string, body?: unknown) => t.app.request('/api/v1' + url, {
      method,
      headers: {
        cookie: w.admin.cookie!,
        'x-requested-with': BRAND.slug,
        'accept-encoding': 'gzip, deflate, br',
        [VERSION_HEADER]: CURRENT_VERSION,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const list = await send('GET', `/channels/${w.pub}/threads`);
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('content-encoding'), 'gzip');
    assert.match(list.headers.get('vary') ?? '', /accept-encoding/i);
    const listed = JSON.parse(gunzipSync(Buffer.from(await list.arrayBuffer())).toString('utf8'));
    assert.equal(listed.data[0].id, thread.id);

    const one = await send('GET', `/threads/${thread.id}`);
    assert.equal(one.headers.get('content-encoding'), null);
    assert.equal(one.headers.get('etag'), '"v1"');
    assert.equal(((await one.json()) as { content: string }).content, long);

    const posted = await send('POST', `/threads/${thread.id}/comments`, { content: long });
    assert.equal(posted.status, 201);
    assert.equal(posted.headers.get('content-encoding'), null);
    assert.equal(((await posted.json()) as { content: string }).content, long);
  } finally {
    t.cleanup();
  }
});
