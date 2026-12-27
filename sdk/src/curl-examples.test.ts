import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SCOPES, issueCredential } from '../../server/src/auth/credentials.ts';
import { proxyNet } from '../../server/src/services/image-proxy.ts';
import { makeTestApp } from '../../server/src/testing.ts';
import { world } from '../../server/src/routes/threads.testkit.ts';

const DOCS = path.resolve(import.meta.dirname, '../../docs/api');

// Splits a shell command the way the examples are written: words, single and double quotes, and
// backslash line continuations.
function words(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let started = false;
  let quote: string | null = null;
  const src = cmd.replaceAll('\\\n', ' ');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
    }
  }
  if (started || cur) out.push(cur);
  return out;
}

export function parseCurl(block: string, env: Record<string, string>) {
  const w = words(block).map((x) => x.replaceAll('$(uuidgen)', crypto.randomUUID()).replace(/\$\{?(\w+)\}?/g, (m, n) => env[n] ?? m));
  assert.equal(w[0], 'curl');
  let method: string | null = null;
  let url = '';
  let body: string | undefined;
  const headers: Record<string, string> = {};
  for (let i = 1; i < w.length; i++) {
    if (w[i] === '-X') method = w[++i]!;
    else if (w[i] === '-H') {
      const h = w[++i]!;
      headers[h.slice(0, h.indexOf(':')).toLowerCase()] = h.slice(h.indexOf(':') + 1).trim();
    } else if (w[i] === '-d') body = w[++i];
    else url = w[i]!;
  }
  return { method: method ?? (body ? 'POST' : 'GET'), url, headers, body };
}

function examples(): { file: string; block: string }[] {
  const files = [path.join(DOCS, 'quickstart.md'), ...readdirSync(path.join(DOCS, 'reference')).filter((f) => f !== 'README.md').map((f) => path.join(DOCS, 'reference', f))];
  return files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/```sh\n(curl[\s\S]*?)\n```/g)].map((m) => ({ file: path.basename(file), block: m[1]! })));
}

test('the curl parser reads the example shapes', () => {
  const env = { HIDOKI_URL: 'http://x', HIDOKI_TOKEN: 'tok' };
  const c = parseCurl('curl -X POST "$HIDOKI_URL/api/v1/a/1" \\\n  -H "Authorization: Bearer $HIDOKI_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d \'{"title":"x y"}\'', env);
  assert.deepEqual(c, { method: 'POST', url: 'http://x/api/v1/a/1', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: '{"title":"x y"}' });
  assert.equal(parseCurl('curl -H "A: b" $HIDOKI_URL/api/v1/c', env).method, 'GET');
});

// Each example runs against a fresh server with a token holding every scope. An example is stale
// when its route is gone, its body no longer validates, or its token or scopes are rejected.
// Answers that mean "that object doesn't exist" or "a person must do this" are fine: the examples
// use ids and values that make sense on paper.
test('every curl example in the quickstart and the reference reaches its route and passes validation', async () => {
  // The image proxy example would fetch its sample URL; a fake upstream answers instead.
  const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000000', 'hex');
  const saved = { ...proxyNet };
  Object.assign(proxyNet, {
    lookup: async () => [{ address: '93.184.215.14', family: 4 }],
    transport: async () => ({ status: 200, headers: { 'content-type': 'image/png' }, body: (async function* () { yield PNG; })(), destroy: () => {} }),
  });
  try {
    await runExamples();
  } finally {
    Object.assign(proxyNet, saved);
  }
});

async function runExamples() {
  const all = examples();
  assert.ok(all.length >= 100, `only ${all.length} curl examples found`);
  const failures: string[] = [];
  for (const { file, block } of all) {
    const t = makeTestApp();
    try {
      const w = await world(t);
      const cred = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: [...SCOPES] });
      const req = parseCurl(block, { HIDOKI_URL: 'http://localhost:8080', HIDOKI_TOKEN: cred.token });
      // Scheduling endpoints refuse a fixed time once it has passed, so theirs moves to tomorrow.
      req.body = req.body?.replace(/"(sendAt|startsAt)":\d+/g, (_, k) => `"${k}":${Math.floor(Date.now() / 1000) + 86_400}`);
      const res = await t.app.request(req.url, { method: req.method, headers: req.headers, body: req.body });
      const type = res.headers.get('content-type') ?? '';
      const text = type.includes('event-stream') ? '' : await res.text();
      void res.body?.cancel().catch(() => {});
      let json: any = {};
      try {
        json = type.includes('json') && text ? JSON.parse(text) : {};
      } catch {}
      const code = json.code ?? json.error?.code;
      const stale =
        res.status === 401 || res.status === 405 || res.status >= 500 ||
        (res.status === 404 && !type.includes('problem+json')) ||
        code === 'validation_error' || code === 'invalid_json' || code === 'insufficient_scope' || code === 'unsupported_version';
      if (stale) failures.push(`${file}: ${req.method} ${req.url.replace('http://localhost:8080', '')} -> ${res.status} ${code ?? ''} ${json.detail ?? ''}`);
    } finally {
      t.cleanup();
    }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
}

test('control: a curl example for a route that doesn\'t exist is reported stale', async () => {
  const t = makeTestApp();
  try {
    const res = await t.app.request('/api/v1/no/such/route', { headers: { authorization: 'Bearer x', 'hidoki-version': '2026-11-24' } });
    assert.ok(res.status === 401 || (res.status === 404 && !(res.headers.get('content-type') ?? '').includes('problem+json')));
  } finally {
    t.cleanup();
  }
});
