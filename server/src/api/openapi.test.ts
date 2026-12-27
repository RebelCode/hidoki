import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTestApp } from '../testing.ts';

const COMMITTED = path.resolve(import.meta.dirname, '../../../docs/api/openapi.json');

test('GET /api/v1/openapi.json is public and covers every registry operation', async () => {
  const t = makeTestApp();
  try {
    const res = await t.app.request('/api/v1/openapi.json');
    assert.equal(res.status, 200);
    const doc: any = await res.json();
    assert.equal(doc.openapi, '3.1.0');
    const ids = Object.values<any>(doc.paths).flatMap((p) => Object.values<any>(p).map((op) => op.operationId));
    assert.ok(ids.length >= 50, `only ${ids.length} operations`);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(doc.components.schemas.Problem);
    assert.deepEqual(Object.keys(doc.components.securitySchemes), ['bearer', 'oauth2', 'session']);
  } finally {
    t.cleanup();
  }
});

test('documented operations carry scopes, path parameters and problem responses', async () => {
  const t = makeTestApp();
  try {
    const doc: any = await (await t.app.request('/api/v1/openapi.json')).json();
    const op = doc.paths['/workspaces/{ws}/events'].get;
    assert.equal(op.operationId, 'listEvents');
    assert.deepEqual(op.security[0], { bearer: ['events:read'] });
    assert.ok(op.parameters.some((p: any) => p.name === 'ws' && p.in === 'path' && p.required));
    assert.ok(op.parameters.some((p: any) => p.name === 'limit' && p.in === 'query'));
    assert.ok(op.responses['404'].content['application/problem+json']);
    assert.deepEqual(doc.paths['/health'].get.security, []);
    assert.ok(doc.paths['/threads/{id}/transcript'].get['x-hidoki-mcp-tools'].some((t: any) => t.name === 'read_thread' && t.rename.id === 'threadId'));
  } finally {
    t.cleanup();
  }
});

test('docs/api/openapi.json matches the generated document', async () => {
  const t = makeTestApp();
  try {
    const generated = JSON.stringify(await (await t.app.request('/api/v1/openapi.json')).json(), null, 2) + '\n';
    if (process.env.UPDATE_OPENAPI) {
      mkdirSync(path.dirname(COMMITTED), { recursive: true });
      writeFileSync(COMMITTED, generated);
    }
    assert.equal(readFileSync(COMMITTED, 'utf8'), generated, 'run UPDATE_OPENAPI=1 npm test -w server -- to regenerate');
  } finally {
    t.cleanup();
  }
});

test('the OpenAPI document is built once per app and served with an ETag', async () => {
  const t = makeTestApp();
  try {
    const first = await t.app.request('/api/v1/openapi.json');
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.match(etag ?? '', /^"[\w-]{20,}"$/);
    assert.match(first.headers.get('content-type') ?? '', /^application\/json/);
    const text = await first.text();
    const second = await t.app.request('/api/v1/openapi.json');
    assert.equal(second.headers.get('etag'), etag);
    assert.equal(await second.text(), text);
    const revalidated = await t.app.request('/api/v1/openapi.json', { headers: { 'if-none-match': etag! } });
    assert.equal(revalidated.status, 304);
    assert.equal(await revalidated.text(), '');
    const stale = await t.app.request('/api/v1/openapi.json', { headers: { 'if-none-match': '"old"' } });
    assert.equal(stale.status, 200, 'control: another tag gets the document');
  } finally {
    t.cleanup();
  }
});
