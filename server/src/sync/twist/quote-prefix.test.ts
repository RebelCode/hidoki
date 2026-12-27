import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb, run } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { fromTwistContent, stripPrefix, withPrefix } from './content.ts';
import { labelNames, stripQuoteLabels } from './quote-prefix.ts';

// A workspace whose people are Mark Zahra and Omid A, and an agent named Release Bot.
function workspaceDb() {
  const db = openDb(':memory:');
  migrate(db);
  db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0), (2, 'Other', 0)");
  db.exec("INSERT INTO users (id, email, name, created_at) VALUES (1, 'm@example.com', 'Mark Zahra', 0), (2, 'o@example.com', 'Omid A', 0), (3, 'p@example.com', 'Please', 0)");
  db.exec("INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (1, 1, 'ADMIN', 0), (1, 2, 'USER', 0), (2, 3, 'USER', 0)");
  run(db, "INSERT INTO users (id, email, name, kind, created_at) VALUES (4, 'bot@agents.invalid', 'Release Bot', 'agent', 0)");
  run(db, 'INSERT INTO agents (user_id, workspace_id, owner_id, created_at) VALUES (4, 1, 1, 0)');
  return db;
}
const link = { db: workspaceDb(), workspaceId: 1, twistWorkspaceId: 2, publicUrl: 'https://chat.example.com' };
const PREFIX = 'Mark Zahra via Hidoki:';
const POST = '> @Mark Z. https://example.com/file Check this out.\n\nThat is fine.';
const REPLY = '> Mark Zahra via Hidoki: > @Mark Z. https://example.com/file Check this out.\n>\n> @Omid A the idea is there.\n\nThat is fine.';
const CLEAN = '> @Mark Z. https://example.com/file Check this out.\n>\n> @Omid A the idea is there.\n\nThat is fine.';

test('push: a post that starts with block markdown gets its label on its own line', () => {
  assert.equal(withPrefix(PREFIX, POST), PREFIX + '\n\n' + POST);
  for (const c of ['- one\n- two', '* one', '1. one', '2) two', '# Title', '## Title', '```js\nx\n```', '| a | b |\n|---|---|\n| 1 | 2 |']) {
    assert.equal(withPrefix(PREFIX, c), PREFIX + '\n\n' + c, c);
  }
});

test('push: plain text keeps the label on the same line', () => {
  assert.equal(withPrefix(PREFIX, 'hello'), PREFIX + ' hello');
  assert.equal(withPrefix(PREFIX, 'a > b'), PREFIX + ' a > b');
  assert.equal(withPrefix(PREFIX, '-5 degrees'), PREFIX + ' -5 degrees');
  assert.equal(withPrefix(PREFIX, '#hashtag'), PREFIX + ' #hashtag');
  assert.equal(withPrefix(PREFIX, ''), PREFIX);
  assert.equal(withPrefix(null, POST), POST);
});

test('push and strip round trip for both the new form and the old glued form', () => {
  assert.equal(stripPrefix(PREFIX, withPrefix(PREFIX, POST)), POST);
  assert.equal(stripPrefix(PREFIX, PREFIX + ' ' + POST), POST, 'old glued form');
  assert.equal(stripPrefix(PREFIX, 'Mark Zahra via Filo: ' + POST), POST, 'pre-rename glued form');
  assert.equal(stripPrefix(PREFIX, 'Mark Zahra via Filo:\n\n' + POST), POST, 'pre-rename own-line form');
  assert.equal(stripPrefix(PREFIX, 'hello'), 'hello');
});

test('pull: the real quote reply loses the label and keeps its quote lines', () => {
  assert.equal(stripQuoteLabels(REPLY), CLEAN);
  assert.equal(fromTwistContent(link, REPLY), CLEAN);
  assert.equal(stripQuoteLabels('> Mark Zahra via Filo: > old text\nreply'), '> old text\nreply');
  assert.equal(stripQuoteLabels('> Mark Zahra via Hidoki: plain text\nreply'), '> plain text\nreply');
});

test('pull: a label on its own quote line (new push form) leaves a bare quote line while the quote goes on, and goes when it ends it', () => {
  assert.equal(stripQuoteLabels('> Mark Zahra via Hidoki:\n> > quoted\n\nreply'), '>\n> > quoted\n\nreply');
  assert.equal(stripQuoteLabels('> > first\n> Mark Zahra via Hidoki:\n> > second'), '> > first\n>\n> > second', 'the two quotes stay apart');
  assert.equal(stripQuoteLabels('> Mark Zahra via Hidoki:\n\nreply'), '\nreply');
});

test('pull: a label at any quote depth goes and the depth stays', () => {
  assert.equal(stripQuoteLabels('> > Mark Zahra via Hidoki: > text\n> > more\n\nreply'), '> > text\n> > more\n\nreply');
  assert.equal(stripQuoteLabels('> > > Mark Zahra via Hidoki: plain'), '> > > plain');
  assert.equal(stripQuoteLabels('>> Mark Zahra via Hidoki: plain'), '>> plain');
});

test('pull: lines inside fenced code are left alone, in a quote or not', () => {
  for (const s of [
    '```\n> Mark Zahra via Hidoki: inside code\n```',
    '> ```\n> Mark Zahra via Hidoki: inside quoted code\n> ```',
    '~~~~\n> Mark Zahra via Hidoki: x\n~~~\n> Mark Zahra via Hidoki: still code\n~~~~',
  ]) assert.equal(stripQuoteLabels(s), s, s);
  assert.equal(stripQuoteLabels('```\ncode\n```\n> Mark Zahra via Hidoki: after'), '```\ncode\n```\n> after', 'after the fence closes');
  assert.equal(stripQuoteLabels('> Mark Zahra via Hidoki: ```js\n> > Omid A via Hidoki: x\n> ```'), '> ```js\n> > Omid A via Hidoki: x\n> ```', 'a fence right after the label');
});

test('pull: CRLF line endings are handled and kept', () => {
  assert.equal(stripQuoteLabels('> Mark Zahra via Hidoki: > text\r\n> more\r\n\r\nreply'), '> text\r\n> more\r\n\r\nreply');
  assert.equal(stripQuoteLabels('> Mark Zahra via Hidoki:\r\n> > quoted\r\nreply'), '>\r\n> > quoted\r\nreply');
});

test("pull: with the workspace's names, only a label naming one of its people or agents counts", () => {
  const names = labelNames(link.db, 1);
  assert.deepEqual([...names].sort(), ['Mark Zahra', 'Omid A', 'Release Bot']);
  assert.equal(stripQuoteLabels('> Please via Hidoki: do this', names), '> Please via Hidoki: do this', 'a sentence, not a label');
  assert.equal(stripQuoteLabels('> Ann Example via Hidoki: hi', names), '> Ann Example via Hidoki: hi', 'nobody here is called that');
  assert.equal(stripQuoteLabels('> Release Bot via Hidoki: shipped', names), '> shipped');
  assert.equal(fromTwistContent(link, '> Please via Hidoki: do this\n\nok'), '> Please via Hidoki: do this\n\nok');
  assert.equal(fromTwistContent(link, '> Omid A via Filo: > old\n\nok'), '> old\n\nok');
});

test('pull: pathological lines finish quickly, under the length cap and over it', () => {
  const cases = [
    '> '.repeat(25_000) + 'x\nsent via Hidoki: x',
    '>'.repeat(50_000) + ' via Hidoki: x',
    '> '.repeat(4000) + 'x\nsent via Hidoki: x',
    '> '.repeat(2000) + 'Mark Zahra' + ' via'.repeat(1000) + '\nsent via Hidoki: x',
    '> ' + 'A '.repeat(4000) + 'via Hidoki: x',
  ];
  for (const s of cases) {
    const started = performance.now();
    assert.equal(stripQuoteLabels(s), s);
    const took = performance.now() - started;
    assert.ok(took < 100, `took ${Math.round(took)} ms on a ${s.length}-character input`);
  }
  const deep = '> '.repeat(1000) + 'Mark Zahra via Hidoki: x';
  assert.equal(stripQuoteLabels(deep), '> '.repeat(1000) + 'x', 'a deep label under the cap is still stripped');
});

test('pull: controls stay unchanged', () => {
  for (const s of [
    '> a normal quote\n\nreply',
    '> we posted it via Hidoki: and then moved on to something else entirely\nreply',
    '> sent via Hidoki yesterday',
    'Mark Zahra via Hidoki: not a quote line',
    'Mark Zahra wrote this',
    '>no space Mark via Hidoki: x',
    '- Mark via Hidoki: in a list',
  ]) assert.equal(stripQuoteLabels(s), s, s);
});
