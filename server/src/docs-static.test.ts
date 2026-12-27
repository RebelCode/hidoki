import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTestApp } from './testing.ts';

const docs = path.resolve(import.meta.dirname, '../../docs');

test('/llms.txt serves the generated file and every page it links to resolves', async () => {
  const t = makeTestApp();
  try {
    const res = await t.app.request('/llms.txt');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /^text\/plain/);
    const text = await res.text();
    assert.equal(text, readFileSync(path.join(docs, 'llms.txt'), 'utf8'));
    const links = [...text.matchAll(/\]\((\/llms\/[^)]+)\)/g)].map((m) => m[1]!);
    assert.ok(links.length > 20, `only ${links.length} links`);
    for (const link of links) assert.equal((await t.app.request(link)).status, 200, link);
    const page = await t.app.request('/llms/quickstart.md');
    assert.match(page.headers.get('content-type')!, /^text\/markdown/);
  } finally {
    t.cleanup();
  }
});

test('the docs routes serve only Markdown and JSON under /llms/', async () => {
  const t = makeTestApp();
  try {
    for (const p of ['/llms/examples/agent.ts', '/llms/examples/package.json.bak', '/llms/..%2fllms.txt', '/llms/..%2f..%2fself-hosting.md', '/llms/nope.md', '/llms/', '/docs/api/quickstart.md']) {
      assert.equal((await t.app.request(p)).status, 404, p);
    }
  } finally {
    t.cleanup();
  }
});
