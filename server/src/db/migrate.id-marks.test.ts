import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, nextId, one, openDb, run, setSetting, tx, type DB } from './db.ts';
import { migrate, schemaVersion } from './migrate.ts';

const next = (db: DB, table: string) => tx(db, () => nextId(db, table));
const mark = (db: DB, table: string) => one<{ m: number }>(db, 'SELECT highest_deleted AS m FROM id_marks WHERE table_name = ?', table)!.m;

const SEED = `
  INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0);
  INSERT INTO channels (id, workspace_id, name, created_at) VALUES (10, 1, 'a', 0), (11, 1, 'b', 0);
  INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) VALUES (100, 1, 10, 't', 0, 0), (101, 1, 11, 'u', 0, 0);
  INSERT INTO comments (id, thread_id, channel_id, workspace_id, posted_at, obj_index) VALUES (1000, 100, 10, 1, 0, 1), (1001, 101, 11, 1, 0, 1);
  INSERT INTO groups (id, workspace_id, name, created_at) VALUES (5, 1, 'g', 0);`;

function seeded() {
  const db = openDb(':memory:');
  migrate(db);
  db.exec(SEED);
  return db;
}

// The same database before migration 132.
function older(fill: (db: DB) => void = () => {}) {
  const db = seeded();
  for (const { name } of all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'id_mark_%'")) db.exec(`DROP TRIGGER ${name}`);
  db.exec('DROP TABLE id_marks');
  fill(db);
  run(db, 'DELETE FROM schema_migrations WHERE version = 132');
  return db;
}

test('every table nextId serves has a mark that a deleted row raises', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('PRAGMA foreign_keys = OFF');
  const values: Record<string, string> = {
    users: "(id, email, name, created_at) VALUES (7, 'a@example.com', 'A', 0)",
    api_tokens: "(id, user_id, name, token_hash, created_at) VALUES (7, 1, 'x', 'x', 0)",
    workspaces: "(id, name, created_at) VALUES (7, 'x', 0)",
    invites: "(id, workspace_id, email, token_hash, created_at, expires_at) VALUES (7, 1, 'x@example.com', 'x', 0, 0)",
    groups: "(id, workspace_id, name, created_at) VALUES (7, 1, 'x', 0)",
    channels: "(id, workspace_id, name, created_at) VALUES (7, 1, 'x', 0)",
    threads: '(id, workspace_id, channel_id, posted_at, last_updated_at) SELECT 7, workspace_id, id, 0, 0 FROM channels',
    comments: '(id, thread_id, channel_id, workspace_id, posted_at, obj_index) SELECT 7, id, channel_id, workspace_id, 0, 1 FROM threads',
    conversations: '(id, workspace_id, created_at, last_active_at) VALUES (7, 1, 0, 0)',
    conversation_messages: '(id, conversation_id, workspace_id, posted_at, obj_index) SELECT 7, id, workspace_id, 0, 0 FROM conversations',
    mentions: "(id, workspace_id, user_id, target_type, target_id, created_at) VALUES (7, 1, 1, 'thread', 1, 0)",
    incoming_webhooks: "(id, workspace_id, name, token_hash, created_at) VALUES (7, 1, 'x', 'x', 0)",
    outgoing_webhooks: "(id, workspace_id, target_url, secret, created_at) VALUES (7, 1, 'https://example.com', 'x', 0)",
    push_subscriptions: "(id, user_id, kind, endpoint, created_at) VALUES (7, 1, 'relay', 'x', 0)",
    import_jobs: "(id, source, created_at) VALUES (7, 'twist', 0)",
  };
  assert.deepEqual(Object.keys(values).sort(), all<{ t: string }>(db, 'SELECT table_name AS t FROM id_marks ORDER BY t').map((r) => r.t));
  for (const [table, insert] of Object.entries(values)) db.exec(`INSERT INTO ${table} ${insert}`);
  for (const table of Object.keys(values)) {
    assert.equal(next(db, table), 8, table);
    db.exec(`DELETE FROM ${table}`);
    assert.equal(next(db, table), 8, table);
  }
});

test('a cascade raises the marks, and rows with lower ids leave them alone', () => {
  const db = seeded();
  run(db, 'DELETE FROM channels WHERE id = 11');
  assert.deepEqual([next(db, 'channels'), next(db, 'threads'), next(db, 'comments')], [12, 102, 1002]);
  run(db, 'INSERT INTO channels (id, workspace_id, name, created_at) VALUES (3, 1, ?, 0)', 'low');
  run(db, 'DELETE FROM channels WHERE id = 3');
  assert.equal(next(db, 'channels'), 12);
  run(db, 'DELETE FROM workspaces WHERE id = 1');
  assert.deepEqual(['workspaces', 'channels', 'threads', 'comments', 'groups'].map((t) => next(db, t)), [2, 12, 102, 1002, 6]);
});

test('a rolled-back insert or delete changes no mark', () => {
  const db = seeded();
  run(db, 'DELETE FROM threads WHERE id = 101');
  const insert = (id: number) => run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) VALUES (?, 1, 10, 'x', 0, 0)", id);
  const undone = (fn: () => void) => assert.throws(() => tx(db, () => {
    fn();
    throw new Error('undo');
  }), /undo/);
  undone(() => insert(nextId(db, 'threads')));
  assert.equal(next(db, 'threads'), 102);
  undone(() => {
    insert(500);
    run(db, 'DELETE FROM threads WHERE id = 500');
    assert.equal(nextId(db, 'threads'), 501);
  });
  assert.equal(next(db, 'threads'), 102);
});

test('an id from elsewhere is taken only if no row can have had it', () => {
  const db = seeded();
  const prefer = (id: number) => tx(db, () => nextId(db, 'threads', id));
  assert.equal(prefer(50), 50, 'control: nothing was deleted yet');
  assert.equal(prefer(100), 102);
  run(db, 'DELETE FROM threads WHERE id = 101');
  assert.deepEqual([50, 101, 102, 7000, 0, 1.5, Number.MAX_SAFE_INTEGER].map(prefer), [102, 102, 102, 7000, 102, 102, 102]);
});

test('a delete counts however high the id', () => {
  const db = seeded();
  const add = (preferred?: number) => tx(db, () => {
    const id = nextId(db, 'threads', preferred);
    run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) VALUES (?, 1, 10, 'x', 0, 0)", id);
    return id;
  });
  assert.equal(add(2 ** 40), 2 ** 40, 'control: the highest id taken from elsewhere');
  assert.equal(add(2 ** 40 + 5), 2 ** 40 + 1, 'control: one above it is not');
  run(db, 'DELETE FROM threads WHERE id > 101');
  assert.equal(add(), 2 ** 40 + 2);
});

const approval = (kind: string, operation: string | null, command: unknown, approvers: unknown = {}) =>
  `INSERT INTO approvals (workspace_id, requested_by, kind, operation_id, title, command, command_hash, approvers, expires_at, created_at, updated_at)
   VALUES (1, 1, '${kind}', ${operation ? `'${operation}'` : 'NULL'}, 't', '${JSON.stringify(command)}', 'h', '${JSON.stringify(approvers)}', 0, 0, 0)`;

test('migration 132 starts above the deleted rows still named elsewhere, whatever names them', () => {
  const cases: [table: string, expected: number, sql: string][] = [
    ['threads', 300, "INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, thread_id, created_at, updated_at) VALUES (1, 1, 'mention', 'k', 300, 0, 0)"],
    ['threads', 301, approval('gated', 'deleteThread', { target: { type: 'thread', id: 301 } })],
    ['threads', 302, approval('gated', 'bulkMoveThreads', { target: { type: 'channel', id: 10 }, body: { threadIds: [100, 302], channelId: 10 } })],
    ['channels', 31, approval('gated', 'moveThread', { target: { type: 'thread', id: 100, channelId: 10 }, body: { channelId: 31 } })],
    ['conversations', 50, approval('gated', 'createMessage', { target: { conversationId: 50 } })],
    ['threads', 303, `INSERT INTO webhook_endpoints (workspace_id, owner_user_id, url, types, secret, api_version, kind, filter, created_at, updated_at)
      VALUES (1, 1, 'https://example.com', '[]', 'x', '1', 'twist', '{"channelId":null,"threadId":303,"conversationId":null}', 0, 0)`],
    ['comments', 3000, "INSERT INTO saved_items (user_id, workspace_id, target_type, target_id, created_at) VALUES (1, 1, 'comment', 3000, 0)"],
    ['conversation_messages', 40, "INSERT INTO events (id, type, object_type, object_id, audience, created_at) VALUES ('e', 'message.created', 'message', 40, '{}', 0)"],
    ['channels', 30, "INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, api_version, channel_ids, created_at) VALUES ('agk', 1, 'x', 'x', '', 'api', '1', '[10,30]', 0)"],
    ['groups', 9, "UPDATE threads SET groups = '[5,9]' WHERE id = 100"],
    ['workspaces', 4, "INSERT INTO audit_log (at, actor_kind, request_id, operation_id, workspace_id) VALUES (0, 'system', 'r', 'x', 4)"],
  ];
  for (const [table, expected, sql] of cases) {
    const db = older((d) => {
      d.exec('PRAGMA foreign_keys = OFF');
      d.exec(sql);
    });
    const top = schemaVersion(db);
    assert.deepEqual(migrate(db).applied, [132]);
    assert.equal(schemaVersion(db), Math.max(top, 132));
    assert.equal(next(db, table), expected + 1, sql);
  }
});

test('migration 132 counts no reference to a row still there, nor an absurd, malformed or text one', () => {
  const db = older((d) => {
    const name = (value: string) => d.exec(`INSERT INTO events (id, type, thread_id, audience, created_at) VALUES (hex(randomblob(8)), 'x', ${value}, '{}', 0)`);
    for (const value of ['101', "'many'", 'NULL', '-5', String(Number.MAX_SAFE_INTEGER), '9223372036854775807']) name(value);
    d.exec("UPDATE threads SET groups = 'not json' WHERE id = 100");
  });
  migrate(db);
  assert.deepEqual([mark(db, 'threads'), mark(db, 'groups'), next(db, 'threads')], [0, 0, 102]);
});

test('migration 132 goes by no number the server took unchecked', () => {
  const db = older((d) => {
    d.exec('PRAGMA foreign_keys = OFF');
    const sent = { target: { type: 'thread', id: 987654321 }, threadId: 987654321, channelId: 987654321, conversationId: 987654321, threadIds: [987654321], groups: [987654321] };
    d.exec(approval('custom', null, sent));
    d.exec(approval('gated', 'createThread', { target: { type: 'channel', id: 10 }, body: sent }));
    d.exec("INSERT INTO audit_log (at, actor_kind, request_id, operation_id, target_type, target_id) VALUES (0, 'human', 'r', 'unblockUser', 'user', 987654321)");
  });
  migrate(db);
  assert.deepEqual(['threads', 'channels', 'conversations', 'groups'].map((table) => mark(db, table)), [0, 0, 0, 0]);
  assert.equal(mark(db, 'users'), 1, 'only who asked');
});

test('migration 132 counts the people and groups who may approve', () => {
  const policy = (approvers: unknown) => `INSERT INTO approval_policies (workspace_id, kind, channel_id, approvers, created_at) VALUES (1, 'agent_post', 10, '${JSON.stringify(approvers)}', 0)`;
  for (const sql of [
    policy({ users: [70], groups: [5, 9], admins: true }),
    approval('gated', 'deleteThread', {}, { users: [70], groups: [9], admins: false }),
    approval('custom', null, {}, { all: [{ users: [70], groups: [5] }, { users: [1], groups: [9] }] }),
  ]) {
    const db = older((d) => d.exec(sql));
    migrate(db);
    assert.deepEqual([mark(db, 'users'), mark(db, 'groups')], [70, 9], sql);
  }
});

test('migration 132 gets through odd table names, many tables and broken JSON', () => {
  const odd = ['odd name', 'order', 'a"b', "it's", ...Array.from({ length: 40 }, (_, i) => `old_${i}`)];
  const db = older((d) => {
    for (const name of odd) {
      d.exec(`CREATE TABLE "${name.replaceAll('"', '""')}" (thread_id, user_id, creator, created_by, target_type, target_id, kind, local_id, channel_ids)`);
    }
    d.exec('INSERT INTO "a""b" (thread_id) VALUES (400)');
    for (const json of ["'{\"target\":'", "''", "'5'", "'null'", "'[1,2]'", "'{\"target\":\"x\"}'", "'{target:{id:9}}'", "x'ffee'", "x'0c'", "x'7b7d'",
      `'${'['.repeat(1500)}${']'.repeat(1500)}'`, "'{\"body\":{\"threadIds\":5},\"target\":{\"type\":\"thread\",\"id\":123456789012345678901234567890}}'"]) {
      d.exec(`INSERT INTO approvals (workspace_id, requested_by, kind, operation_id, title, command, command_hash, approvers, expires_at, created_at, updated_at)
        VALUES (1, 1, 'gated', 'bulkMoveThreads', 't', ${json}, 'h', ${json}, 0, 0, 0)`);
      d.exec(`INSERT INTO old_0 (channel_ids) VALUES (${json})`);
    }
  });
  migrate(db);
  assert.equal(mark(db, 'threads'), 400);
});

test('running migration 132 again keeps the marks', () => {
  const db = seeded();
  run(db, 'DELETE FROM threads WHERE id = 101');
  setSetting(db, 'schema_version', '131');
  assert.ok(migrate(db).applied.includes(132));
  assert.equal(next(db, 'threads'), 102);
});

test('deletes by a server from before migration 132 count too', () => {
  const db = seeded();
  const maxPlusOne = () => one<{ id: number }>(db, 'SELECT coalesce(max(id), 0) + 1 AS id FROM threads')!.id;
  for (let i = 0; i < 3; i++) run(db, "INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) VALUES (?, 1, 10, 'x', 0, 0)", maxPlusOne());
  run(db, 'DELETE FROM threads WHERE id > 101');
  assert.equal(maxPlusOne(), 102, 'control: that server gives the id out again');
  assert.equal(next(db, 'threads'), 105);
});
