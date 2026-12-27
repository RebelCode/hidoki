import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import type { Transport, UpstreamResponse } from './image-proxy.ts';
import {
  fetchPreview, firstPreviewUrl, linkPreviewJson, parsePreview, PREVIEW_MAX_BYTES, previewFor, previewLimits, previewNet,
} from './link-preview.ts';
import type { Lookup } from './ssrf.ts';

// Every page here comes from fakes, or from a server on this machine: nothing leaves it.

const PUBLIC = 'http://localhost:8080';

type Answer = { status?: number; headers?: Record<string, string>; body?: string | Buffer };
let dns: Record<string, string[]>;
let seen: { url: string; address: string; headers: Record<string, string> }[];
let answers: Record<string, Answer>;
let read: number;
const saved = { ...previewNet };

const lookup: Lookup = async (host) => {
  const addrs = dns[host];
  if (!addrs) throw new Error('getaddrinfo ENOTFOUND ' + host);
  return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

const transport: Transport = async ({ url, pin, headers }) => {
  seen.push({ url: url.href, address: pin.address, headers });
  const a = answers[url.href];
  if (!a) throw new Error('connect ECONNREFUSED');
  const body = Buffer.isBuffer(a.body) ? a.body : Buffer.from(a.body ?? '');
  return {
    status: a.status ?? 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...a.headers },
    body: (async function* () {
      for (let i = 0; i < body.length; i += 64 * 1024) {
        const chunk = body.subarray(i, i + 64 * 1024);
        read += chunk.length;
        yield chunk;
      }
    })(),
    destroy: () => {},
  } satisfies UpstreamResponse;
};

const net = () => ({ lookup, transport, timeoutMs: 1000 });
const page = (head: string) => `<!doctype html><html><head>${head}</head><body><p>Hello</p></body></html>`;

beforeEach(() => {
  dns = { 'docs.acme.com': ['93.184.215.14'], 'cdn.acme.com': ['93.184.215.15'], 'inside.acme.com': ['10.0.0.7'], 'mixed.acme.com': ['93.184.215.16', '192.168.1.2'] };
  seen = [];
  answers = {};
  read = 0;
  previewLimits.perWorkspace.namespaces.clear();
});
afterEach(() => Object.assign(previewNet, saved));

test('the first eligible link wins: code, quotes, images, own-server links and attachments are skipped', () => {
  assert.equal(firstPreviewUrl('See https://docs.acme.com/plan and https://cdn.acme.com/x', PUBLIC), 'https://docs.acme.com/plan');
  assert.equal(firstPreviewUrl('`https://docs.acme.com/code` then https://cdn.acme.com/a', PUBLIC), 'https://cdn.acme.com/a');
  assert.equal(firstPreviewUrl('```\nhttps://docs.acme.com/block\n```\nhttps://cdn.acme.com/b', PUBLIC), 'https://cdn.acme.com/b');
  assert.equal(firstPreviewUrl('> quoting https://docs.acme.com/quoted\nmine: https://cdn.acme.com/c', PUBLIC), 'https://cdn.acme.com/c');
  assert.equal(firstPreviewUrl('![shot](https://cdn.acme.com/s.png) [the doc](https://docs.acme.com/d)', PUBLIC), 'https://docs.acme.com/d');
  assert.equal(firstPreviewUrl('Thread: http://localhost:8080/w/1/t/2 and https://docs.acme.com/e', PUBLIC), 'https://docs.acme.com/e');
  assert.equal(firstPreviewUrl('https://cdn.acme.com/file.pdf https://docs.acme.com/f', PUBLIC, ['https://cdn.acme.com/file.pdf']), 'https://docs.acme.com/f');
  assert.equal(firstPreviewUrl('Look (https://docs.acme.com/g).', PUBLIC), 'https://docs.acme.com/g');
  assert.equal(firstPreviewUrl('Wiki https://docs.acme.com/Foo_(bar), ok', PUBLIC), 'https://docs.acme.com/Foo_(bar)');
  assert.equal(firstPreviewUrl('ftp://docs.acme.com/x mailto:a@b.c [me](mention://user/3)', PUBLIC), null);
  assert.equal(firstPreviewUrl('no links here', PUBLIC), null);
});

test('og tags come first, then twitter tags, then the title and description', () => {
  const og = parsePreview(page(`<meta property="og:title" content="Q1 &amp; Q2 roadmap"><meta property="og:site_name" content="Acme Docs">
    <meta property="og:description" content="  What ships
    when. "><meta property="og:image" content="/img/cover.png"><title>ignored</title>`), 'https://docs.acme.com/roadmap');
  assert.deepEqual(og, { url: 'https://docs.acme.com/roadmap', title: 'Q1 & Q2 roadmap', description: 'What ships when.', siteName: 'Acme Docs', imageUrl: 'https://docs.acme.com/img/cover.png' });

  const tw = parsePreview(page(`<meta name="twitter:title" content="Tweet title"><meta name="twitter:description" content="Short"><meta name="twitter:image" content="https://cdn.acme.com/t.jpg">`), 'https://www.acme.com/x');
  assert.deepEqual(tw, { url: 'https://www.acme.com/x', title: 'Tweet title', description: 'Short', siteName: 'acme.com', imageUrl: 'https://cdn.acme.com/t.jpg' });

  const plain = parsePreview(page(`<title>Plain &#8212; page</title><meta name="description" content="It&#x27;s plain"><meta property="og:image" content="javascript:alert(1)">`), 'https://docs.acme.com/p');
  assert.deepEqual(plain, { url: 'https://docs.acme.com/p', title: 'Plain — page', description: "It's plain", siteName: 'docs.acme.com', imageUrl: null });

  assert.equal(parsePreview(page('<meta name="description" content="No title">'), 'https://docs.acme.com/q'), null);
  const long = parsePreview(page(`<title>${'t'.repeat(500)}</title><meta name="description" content="${'d'.repeat(900)}">`), 'https://docs.acme.com/l')!;
  assert.equal(long.title.length, 200);
  assert.equal(long.description!.length, 300);
  assert.ok(long.title.endsWith('…'));
});

test('a page is fetched through the guard with a fixed User-Agent and no cookies', async () => {
  answers['https://docs.acme.com/plan'] = { body: page('<title>The plan</title>') };
  const r = await fetchPreview('https://docs.acme.com/plan', { allowHttp: false }, net());
  assert.equal(r.status, 'ok');
  assert.equal(r.status === 'ok' && r.preview.title, 'The plan');
  assert.equal(seen[0]!.address, '93.184.215.14');
  assert.match(seen[0]!.headers['user-agent']!, /link-preview/);
  assert.equal(seen[0]!.headers.accept, 'text/html');
  assert.equal(seen[0]!.headers.cookie, undefined);
  assert.equal(seen[0]!.headers.referer, undefined);
});

test('private addresses never get a preview, including after a redirect', async () => {
  for (const url of ['https://10.0.0.1/', 'https://127.0.0.1/x', 'https://[::1]/', 'https://inside.acme.com/', 'https://mixed.acme.com/', 'http://docs.acme.com/plain-http']) {
    assert.equal((await fetchPreview(url, { allowHttp: false }, net())).status, 'error', url);
  }
  assert.equal(seen.length, 0);
  answers['https://docs.acme.com/go'] = { status: 302, headers: { location: 'https://inside.acme.com/admin' } };
  assert.equal((await fetchPreview('https://docs.acme.com/go', { allowHttp: false }, net())).status, 'error');
  assert.deepEqual(seen.map((s) => s.url), ['https://docs.acme.com/go']);
});

test('redirects are followed by hand, at most three', async () => {
  answers['https://docs.acme.com/1'] = { status: 301, headers: { location: '/2' } };
  answers['https://docs.acme.com/2'] = { status: 302, headers: { location: 'https://cdn.acme.com/3' } };
  answers['https://cdn.acme.com/3'] = { status: 307, headers: { location: '/4' } };
  answers['https://cdn.acme.com/4'] = { body: page('<title>Landed</title><meta property="og:image" content="cover.png">') };
  const r = await fetchPreview('https://docs.acme.com/1', { allowHttp: false }, net());
  assert.equal(r.status, 'ok');
  if (r.status === 'ok') {
    assert.equal(r.preview.url, 'https://docs.acme.com/1');
    assert.equal(r.preview.siteName, 'cdn.acme.com');
    assert.equal(r.preview.imageUrl, 'https://cdn.acme.com/cover.png');
  }
  answers['https://cdn.acme.com/4'] = { status: 308, headers: { location: '/5' } };
  answers['https://cdn.acme.com/5'] = { body: page('<title>Too far</title>') };
  assert.equal((await fetchPreview('https://docs.acme.com/1', { allowHttp: false }, net())).status, 'error');
});

test('only HTML is read, and only its first 512 KB', async () => {
  answers['https://docs.acme.com/file.pdf'] = { headers: { 'content-type': 'application/pdf' }, body: '%PDF-1.7' };
  assert.equal((await fetchPreview('https://docs.acme.com/file.pdf', { allowHttp: false }, net())).status, 'none');
  answers['https://docs.acme.com/404'] = { status: 404, body: page('<title>Not found</title>') };
  assert.equal((await fetchPreview('https://docs.acme.com/404', { allowHttp: false }, net())).status, 'error');

  answers['https://docs.acme.com/huge'] = { body: page('<title>Huge</title>') + 'x'.repeat(4 * 1024 * 1024) };
  const r = await fetchPreview('https://docs.acme.com/huge', { allowHttp: false }, net());
  assert.equal(r.status, 'ok');
  assert.ok(read <= PREVIEW_MAX_BYTES + 64 * 1024, `read ${read} bytes`);
  answers['https://docs.acme.com/late'] = { body: 'x'.repeat(PREVIEW_MAX_BYTES + 10) + '<title>Too late</title>' };
  assert.equal((await fetchPreview('https://docs.acme.com/late', { allowHttp: false }, net())).status, 'none');
});

test('a real HTTP server on this machine: the transport reads the page and honours the charset', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/latin') {
      res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' });
      res.end(Buffer.from(page('<title>Caf\xe9 menu</title>'), 'latin1'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page(`<meta property="og:title" content="Local page"><meta property="og:description" content="Seen with ${req.headers['user-agent']}">`));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    // The guard sees a public address; the real transport is then pointed at this machine.
    const local: Transport = (req) => saved.transport({ ...req, pin: { address: '127.0.0.1', family: 4 } });
    const n = { lookup: async () => [{ address: '93.184.215.14', family: 4 }], transport: local, timeoutMs: 2000 };
    const r = await fetchPreview(`http://docs.acme.com:${port}/page`, { allowHttp: true }, n);
    assert.equal(r.status, 'ok');
    assert.equal(r.status === 'ok' && r.preview.title, 'Local page');
    assert.match(r.status === 'ok' ? r.preview.description ?? '' : '', /Hidoki-link-preview|link-preview/);
    const latin = await fetchPreview(`http://docs.acme.com:${port}/latin`, { allowHttp: true }, n);
    assert.equal(latin.status === 'ok' && latin.preview.title, 'Café menu');
    assert.equal((await fetchPreview(`http://docs.acme.com:${port}/page`, { allowHttp: false }, n)).status, 'error');
  } finally {
    server.close();
  }
});

test('the cache answers repeat links without fetching again', async () => {
  const t = makeTestApp({ linkPreviews: true });
  try {
    answers['https://docs.acme.com/plan'] = { body: page('<title>The plan</title>') };
    answers['https://docs.acme.com/none'] = { body: page('<p>no title</p>') };
    const first = await previewFor(t.deps, 'https://docs.acme.com/plan#section', 1, net());
    assert.equal(first?.title, 'The plan');
    assert.equal(first?.url, 'https://docs.acme.com/plan#section');
    const again = await previewFor(t.deps, 'HTTPS://DOCS.acme.com/plan', 2, net());
    assert.equal(again?.title, 'The plan');
    assert.equal(seen.length, 1);
    assert.equal(await previewFor(t.deps, 'https://docs.acme.com/none', 1, net()), null);
    assert.equal(await previewFor(t.deps, 'https://docs.acme.com/none', 1, net()), null);
    assert.equal(seen.length, 2);
    // An old answer is fetched again.
    t.db.prepare('UPDATE link_previews SET fetched_at = fetched_at - 8 * 86400').run();
    await previewFor(t.deps, 'https://docs.acme.com/plan', 1, net());
    assert.equal(seen.length, 3);
  } finally {
    t.cleanup();
  }
});

test('each workspace has a fetch budget; cache hits are free', async () => {
  const t = makeTestApp({ linkPreviews: true });
  try {
    for (let i = 0; i < 125; i++) answers[`https://docs.acme.com/p${i}`] = { body: page(`<title>P${i}</title>`) };
    const results = [];
    for (let i = 0; i < 125; i++) results.push(await previewFor(t.deps, `https://docs.acme.com/p${i}`, 7, net()));
    assert.equal(results.filter((r) => r === undefined).length, 5);
    assert.equal((await previewFor(t.deps, 'https://docs.acme.com/p0', 7, net()))?.title, 'P0');
    assert.equal((await previewFor(t.deps, 'https://docs.acme.com/p124', 8, net()))?.title, 'P124');
  } finally {
    t.cleanup();
  }
});

test('removed previews and switched-off workspaces serialize as null', () => {
  const p = { url: 'https://docs.acme.com', title: 'T', description: null, siteName: 'Acme', imageUrl: null };
  assert.deepEqual(linkPreviewJson(JSON.stringify(p), true), p);
  assert.equal(linkPreviewJson(JSON.stringify(p), false), null);
  assert.equal(linkPreviewJson(JSON.stringify({ url: p.url, hidden: true }), true), null);
  assert.equal(linkPreviewJson(null, true), null);
  assert.equal(linkPreviewJson('not json', true), null);
});
