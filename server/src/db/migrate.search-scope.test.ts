import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspaceToken } from '../services/search-index.ts';
import { all, openDb, run } from './db.ts';
import { migrate } from './migrate.ts';

test('the search scope migration rebuilds an existing index with workspace tokens and word lists', () => {
  const db = openDb(':memory:');
  migrate(db);
  // The index as it was before: no workspace column, no word lists.
  db.exec('DROP TABLE search');
  db.exec('DROP TABLE search_terms');
  db.exec(`CREATE VIRTUAL TABLE search USING fts5(kind UNINDEXED, ref_id UNINDEXED, workspace_id UNINDEXED, scope_id UNINDEXED, title, body,
    tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')`);
  const insert = db.prepare('INSERT INTO search (rowid, kind, ref_id, workspace_id, scope_id, title, body) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run(7, 'thread', 1, 1, 10, 'Customer interviews', 'Notes from five calls');
  insert.run(9, 'comment', 2, 2, 20, '', 'Kiwi deploy notes');
  insert.run(11, 'thread', 3, 2, 20, 'Kiwi', 'kiwi kiwi');
  run(db, "UPDATE settings SET value = '84' WHERE key = 'schema_version'");

  assert.ok(migrate(db).applied.includes(85));
  const lookup = (workspaceId: number, words: string) => all<{ rowid: number }>(db,
    'SELECT rowid FROM search WHERE search MATCH ? ORDER BY rowid', `workspace : "${workspaceToken(workspaceId)}" AND (${words})`).map((r) => r.rowid);
  assert.deepEqual(lookup(1, '"customer"'), [7], 'rows keep their rowids and gain their workspace');
  assert.deepEqual(lookup(2, '"customer"'), []);
  assert.deepEqual(lookup(2, '"notes"'), [9]);
  assert.deepEqual(all<object>(db, 'SELECT kind, ref_id, workspace_id, scope_id FROM search WHERE rowid = 9').map((r) => ({ ...r })), [{ kind: 'comment', ref_id: 2, workspace_id: 2, scope_id: 20 }]);
  const terms = (workspaceId: number) => all<{ term: string; docs: number }>(db, 'SELECT term, docs FROM search_terms WHERE workspace_id = ? ORDER BY term', workspaceId)
    .map((r) => `${r.term}:${r.docs}`);
  assert.deepEqual(terms(1), ['calls:1', 'customer:1', 'five:1', 'from:1', 'interviews:1', 'notes:1']);
  assert.deepEqual(terms(2), ['deploy:1', 'kiwi:2', 'notes:1'], 'each word counts the posts that hold it');

  // Running it again changes nothing.
  run(db, "UPDATE settings SET value = '84' WHERE key = 'schema_version'");
  migrate(db);
  assert.deepEqual(lookup(1, '"customer"'), [7]);
  assert.equal(all(db, 'SELECT 1 FROM search').length, 3);
  assert.deepEqual(terms(2), ['deploy:1', 'kiwi:2', 'notes:1']);
});
