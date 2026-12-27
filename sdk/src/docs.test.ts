import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PROBLEMS } from '../../server/src/api/problems.ts';
import { render } from '../scripts/docs.ts';

const DOCS = path.resolve(import.meta.dirname, '../../docs');

test('the generated reference, problem catalogue and llms.txt match what is committed', () => {
  const files = render();
  assert.ok(Object.keys(files).length > 20, 'expected a page per tag plus the catalogue');
  for (const [rel, text] of Object.entries(files)) {
    assert.equal(readFileSync(path.join(DOCS, rel), 'utf8'), text, `${rel} is stale: run npm run docs -w sdk`);
  }
});

test('every problem slug has a section the type URL can land on', () => {
  const page = readFileSync(path.join(DOCS, 'api/problems.md'), 'utf8');
  for (const slug of Object.keys(PROBLEMS)) assert.ok(page.includes(`\n## ${slug}\n`), slug);
});

test('every operation in openapi.json appears in the reference', () => {
  const doc = JSON.parse(readFileSync(path.join(DOCS, 'api/openapi.json'), 'utf8'));
  const ids = Object.values<any>(doc.paths).flatMap((p) => Object.values<any>(p).map((op) => op.operationId as string));
  const text = Object.entries(render()).filter(([k]) => k.startsWith('api/reference/')).map(([, v]) => v).join('\n');
  assert.ok(ids.length >= 100);
  for (const id of ids) assert.ok(text.includes(`## ${id}\n`), id);
});

test('every relative link in the guides resolves to a file', () => {
  const pages = ['quickstart', 'agents', 'webhooks', 'events', 'oauth', 'mcp', 'rate-limits', 'versions', 'sdk', 'problems'];
  let checked = 0;
  for (const page of pages) {
    const text = readFileSync(path.join(DOCS, 'api', page + '.md'), 'utf8');
    for (const m of text.matchAll(/\]\((?!https?:)([^)#]+)(#[^)]*)?\)/g)) {
      readFileSync(path.resolve(DOCS, 'api', m[1]!));
      checked++;
    }
  }
  assert.ok(checked > 10, `only ${checked} links checked`);
});
