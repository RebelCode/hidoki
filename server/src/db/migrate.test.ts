import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, nextId, openDb, tx } from './db.ts';
import { listMigrations, migrate, schemaVersion } from './migrate.ts';
import { codeMigrations } from './migrations/code.ts';

const EXPECTED_TABLES = [
  'api_tokens', 'channel_members', 'channels', 'comments', 'conversation_messages', 'conversation_users', 'conversations',
  'email_changes', 'file_refs', 'files', 'group_members', 'groups', 'import_id_map', 'import_jobs', 'incoming_webhooks', 'invites', 'mentions', 'outgoing_webhooks',
  'password_resets', 'push_subscriptions', 'reactions', 'saved_items', 'search', 'sessions', 'settings', 'signups', 'thread_participants',
  'scheduled_posts', 'follow_ups', 'thread_user_state', 'threads', 'users', 'workspace_users', 'workspaces', 'thread_templates', 'recurring_threads',
  'polls', 'poll_options', 'poll_votes', 'wporg_plugins', 'wporg_subscriptions', 'wporg_posts',
  'github_subscriptions', 'github_items', 'github_deliveries',
  'private_sites',
];

test('migrate creates the full schema on an empty database', () => {
  const db = openDb(':memory:');
  assert.equal(schemaVersion(db), 0);
  const result = migrate(db);
  assert.equal(result.from, 0);
  const versions = listMigrations().map((m) => m.version);
  assert.ok(versions.includes(11), 'the files_by_workspace code migration is registered');
  assert.equal(result.to, Math.max(...versions));
  assert.deepEqual(result.applied, versions.filter((v) => v > 1));
  const tables = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'search_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  assert.deepEqual(EXPECTED_TABLES.filter((name) => !tables.includes(name)), []);
  assert.equal(migrate(db).applied.length, 0);
  db.exec("INSERT INTO search (kind, ref_id, workspace_id, scope_id, title, body) VALUES ('thread', 1, 1, 1, 'Release plan', 'ship on friday')");
  assert.equal(all(db, "SELECT ref_id FROM search WHERE search MATCH 'fri*'").length, 1);
});

test('numbered migrations apply in order on an existing database', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'migrations-'));
  const file = path.join(dir, 'app.db');
  try {
    const db = openDb(file);
    migrate(db, { migrationsDir: path.join(dir, 'none') });
    writeFileSync(path.join(dir, '0002_extra.sql'), 'CREATE TABLE extra (id INTEGER PRIMARY KEY);');
    writeFileSync(path.join(dir, '0003_more.sql'), 'ALTER TABLE extra ADD COLUMN note TEXT;');
    const result = migrate(db, { migrationsDir: dir });
    assert.deepEqual(result.applied, [2, 3]);
    assert.equal(schemaVersion(db), 3);
    assert.deepEqual(migrate(db, { migrationsDir: dir }).applied, []);
    assert.equal(all<{ journal_mode: string }>(db, 'PRAGMA journal_mode')[0]!.journal_mode, 'wal');
    assert.equal(all<{ foreign_keys: number }>(db, 'PRAGMA foreign_keys')[0]!.foreign_keys, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nextId allocates max+1 and requires a transaction', () => {
  const db = openDb(':memory:');
  migrate(db);
  assert.throws(() => nextId(db, 'users'), /transaction/);
  assert.throws(() => tx(db, () => nextId(db, 'sqlite_master')), /unknown table/);
  tx(db, () => {
    db.exec("INSERT INTO users (id, email, name, created_at) VALUES (500, 'a@example.com', 'A', 0)");
    assert.equal(nextId(db, 'users'), 501);
  });
});

test('object indexes are unique per parent and child scope must match the parent', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec(`
    INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0), (2, 'Other', 0);
    INSERT INTO channels (id, workspace_id, name, created_at) VALUES (10, 1, 'a', 0), (11, 1, 'b', 0), (20, 2, 'c', 0);
    INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) VALUES (100, 1, 10, 't', 0, 0);
    INSERT INTO comments (id, thread_id, channel_id, workspace_id, posted_at, obj_index) VALUES (1000, 100, 10, 1, 0, 1);
    INSERT INTO conversations (id, workspace_id, created_at, last_active_at) VALUES (50, 1, 0, 0);
    INSERT INTO conversation_messages (id, conversation_id, workspace_id, posted_at, obj_index) VALUES (5000, 50, 1, 0, 0);
  `);
  assert.throws(() => db.exec('INSERT INTO comments (id, thread_id, channel_id, workspace_id, posted_at, obj_index) VALUES (1001, 100, 10, 1, 0, 1)'), /UNIQUE/);
  assert.throws(() => db.exec('INSERT INTO conversation_messages (id, conversation_id, workspace_id, posted_at, obj_index) VALUES (5001, 50, 1, 0, 0)'), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO threads (id, workspace_id, channel_id, title, posted_at, last_updated_at) VALUES (101, 2, 10, 'x', 0, 0)"), /must match its channel/);
  assert.throws(() => db.exec('INSERT INTO comments (id, thread_id, channel_id, workspace_id, posted_at, obj_index) VALUES (1002, 100, 11, 1, 0, 2)'), /must match its thread/);
  assert.throws(() => db.exec('INSERT INTO comments (id, thread_id, channel_id, workspace_id, posted_at, obj_index) VALUES (1003, 100, 10, 2, 0, 3)'), /must match its thread/);
  assert.throws(() => db.exec('INSERT INTO conversation_messages (id, conversation_id, workspace_id, posted_at, obj_index) VALUES (5002, 50, 2, 0, 1)'), /must match its conversation/);
  assert.throws(() => db.exec('UPDATE threads SET channel_id = 20 WHERE id = 100'), /must match its channel/);
  tx(db, () => {
    db.exec('UPDATE threads SET channel_id = 11 WHERE id = 100');
    db.exec('UPDATE comments SET channel_id = 11 WHERE thread_id = 100');
  });
  db.exec('INSERT INTO comments (id, thread_id, channel_id, workspace_id, posted_at, obj_index) VALUES (1004, 100, 11, 1, 0, 2)');
});

test('migration 11 moves stored files under their workspace directory', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'relocate-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    migrate(db, { dataDir: dir });
    db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (7, 'Acme', 0)");
    const put = (id: string, ws: number | null, rel: string, body: string | null) => {
      db.prepare("INSERT INTO files (id, workspace_id, file_name, mime, size, sha256, created_at, path) VALUES (?, ?, 'a', 'text/plain', 1, 'x', 0, ?)").run(id, ws, rel);
      if (body !== null) {
        mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
        writeFileSync(path.join(dir, rel), body);
      }
    };
    put('AbcFile1', 7, 'files/Ab/AbcFile1', 'one');
    put('XyAvatar', null, 'files/Xy/XyAvatar', 'two');
    put('QrMoved1', 7, 'files/Qr/QrMoved1', null);
    mkdirSync(path.join(dir, 'files/7/Qr'), { recursive: true });
    writeFileSync(path.join(dir, 'files/7/Qr/QrMoved1'), 'three');
    const relocate = codeMigrations.find((m) => m.name === 'files_by_workspace')!;
    tx(db, () => relocate.up(db, { dataDir: dir }));
    tx(db, () => relocate.up(db, { dataDir: dir }));
    const paths = all<{ id: string; path: string }>(db, 'SELECT id, path FROM files ORDER BY id').map((r) => ({ id: r.id, path: r.path }));
    assert.deepEqual(paths, [
      { id: 'AbcFile1', path: 'files/7/Ab/AbcFile1' },
      { id: 'QrMoved1', path: 'files/7/Qr/QrMoved1' },
      { id: 'XyAvatar', path: 'files/users/Xy/XyAvatar' },
    ]);
    assert.equal(readFileSync(path.join(dir, 'files/7/Ab/AbcFile1'), 'utf8'), 'one');
    assert.equal(readFileSync(path.join(dir, 'files/users/Xy/XyAvatar'), 'utf8'), 'two');
    assert.equal(existsSync(path.join(dir, 'files/Ab/AbcFile1')), false);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two migrations with the same version are refused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dupe-'));
  try {
    writeFileSync(path.join(dir, '0002_a.sql'), 'SELECT 1;');
    writeFileSync(path.join(dir, '0002_b.sql'), 'SELECT 1;');
    assert.throws(() => listMigrations(dir), /share version 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a database at 43 that is missing 38 and 39 applies only those two', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gaps-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    const sql = path.join(dir, 'sql');
    mkdirSync(sql);
    const add = (n: string, body: string) => writeFileSync(path.join(sql, n), body);
    add('0002_a.sql', 'CREATE TABLE a (id INTEGER PRIMARY KEY);');
    add('0040_c.sql', 'CREATE TABLE c (id INTEGER PRIMARY KEY);');
    add('0043_d.sql', 'CREATE TABLE d (id INTEGER PRIMARY KEY);');
    assert.deepEqual(migrate(db, { migrationsDir: sql }).applied, [2, 40, 43]);
    assert.equal(schemaVersion(db), 43);
    // Two branches land later with lower numbers. Plain CREATE TABLE throws if anything reruns.
    add('0038_b.sql', 'CREATE TABLE b (id INTEGER PRIMARY KEY);');
    add('0039_b2.sql', 'ALTER TABLE b ADD COLUMN note TEXT;');
    assert.deepEqual(migrate(db, { migrationsDir: sql }).applied, [38, 39]);
    assert.equal(schemaVersion(db), 43, 'the version stays the highest applied number');
    assert.deepEqual(all<{ name: string }>(db, "PRAGMA table_info(b)").map((c) => c.name), ['id', 'note']);
    assert.deepEqual(all<{ version: number }>(db, 'SELECT version FROM schema_migrations WHERE version > 1 ORDER BY version').map((r) => r.version),
      [2, 38, 39, 40, 43]);
    assert.deepEqual(migrate(db, { migrationsDir: sql }).applied, []);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production's shape, version 31 and no schema_migrations table, backfills and then applies the newer ones", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'backfill-'));
  try {
    const db = openDb(path.join(dir, 'app.db'));
    const sql = path.join(dir, 'sql');
    mkdirSync(sql);
    const add = (n: string, body: string) => writeFileSync(path.join(sql, n), body);
    add('0002_a.sql', 'CREATE TABLE a (id INTEGER PRIMARY KEY);');
    add('0031_b.sql', 'CREATE TABLE b (id INTEGER PRIMARY KEY);');
    migrate(db, { migrationsDir: sql });
    // What a server that predates the table looks like.
    db.exec('DROP TABLE schema_migrations');
    assert.equal(schemaVersion(db), 31);
    add('0032_billing.sql', 'CREATE TABLE billing (id INTEGER PRIMARY KEY);');
    add('0033_c.sql', 'CREATE TABLE c (id INTEGER PRIMARY KEY);');
    assert.deepEqual(migrate(db, { migrationsDir: sql }).applied, [32, 33], 'nothing at or below 31 reruns');
    assert.equal(schemaVersion(db), 33);
    const recorded = all<{ version: number }>(db, 'SELECT version FROM schema_migrations ORDER BY version').map((r) => r.version);
    assert.deepEqual(recorded, [...Array.from({ length: 31 }, (_, i) => i + 1), 32, 33]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('code and SQL migrations interleave in numeric order', () => {
  const db = openDb(':memory:');
  migrate(db);
  const versions = listMigrations().map((m) => m.version);
  const recorded = all<{ version: number }>(db, 'SELECT version FROM schema_migrations ORDER BY version').map((r) => r.version);
  assert.deepEqual(versions.filter((v) => !recorded.includes(v)), [], 'every SQL and code migration is recorded');
  assert.equal(schemaVersion(db), Math.max(...versions));
});

test('migration 93 adds the workspace accent column, NULL for existing workspaces, and can run twice', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'Acme', 0)");
  assert.equal(all<{ accent: string | null }>(db, 'SELECT accent FROM workspaces')[0]!.accent, null);
  const m = codeMigrations.find((x) => x.version === 93)!;
  assert.equal(m.name, 'workspace_accent');
  m.up(db, {});
  assert.equal(all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').filter((c) => c.name === 'accent').length, 1);
});

test('migration 95 adds channels.symbol once and leaves the Twist icon alone', () => {
  const db = openDb(':memory:');
  migrate(db);
  const cols = () => all<{ name: string }>(db, 'PRAGMA table_info(channels)').map((c) => c.name);
  assert.ok(cols().includes('symbol'));
  assert.ok(cols().includes('icon'));
  // Rerunning the step (as a branch landing out of order would) is a no-op, not a duplicate column error.
  const step = codeMigrations.find((m) => m.version === 95)!;
  tx(db, () => step.up(db, {}));
  assert.equal(cols().filter((c) => c === 'symbol').length, 1);
});

test('migration 98 adds channels.logo_file_id and its index once', () => {
  const db = openDb(':memory:');
  migrate(db);
  const cols = () => all<{ name: string }>(db, 'PRAGMA table_info(channels)').map((c) => c.name);
  const indexes = () => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'channels'").map((r) => r.name);
  assert.ok(cols().includes('logo_file_id'));
  assert.ok(indexes().includes('idx_channels_logo_file'));
  const step = codeMigrations.find((m) => m.version === 98)!;
  tx(db, () => step.up(db, {}));
  assert.equal(cols().filter((c) => c === 'logo_file_id').length, 1);
});

test('migration 94 adds channels.alerts and channel_members.notify, and running it again changes nothing', () => {
  const db = openDb(':memory:');
  migrate(db);
  const columns = (table: string) => all<{ name: string; dflt_value: string | null }>(db, `PRAGMA table_info(${table})`);
  assert.equal(columns('channels').find((c) => c.name === 'alerts')?.dflt_value, '0');
  assert.ok(columns('channel_members').some((c) => c.name === 'notify'));
  const m = codeMigrations.find((x) => x.version === 94)!;
  assert.equal(m.name, 'alerts_channels');
  m.up(db, {});
  assert.equal(columns('channels').filter((c) => c.name === 'alerts').length, 1);
  assert.equal(columns('channel_members').filter((c) => c.name === 'notify').length, 1);
  db.exec("INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0)");
  db.exec("INSERT INTO channels (id, workspace_id, name, created_at) VALUES (1, 1, 'Deploys', 0)");
  assert.throws(() => db.exec("INSERT INTO channel_members (channel_id, user_id, joined_at, notify) VALUES (1, 1, 0, 'loud')"), /CHECK/);
});

test('migration 96 adds scheduled_posts to an existing database', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE scheduled_posts');
  db.exec('DELETE FROM schema_migrations WHERE version = 96');
  assert.deepEqual(migrate(db).applied, [96]);
  const cols = all<{ name: string }>(db, 'PRAGMA table_info(scheduled_posts)').map((c) => c.name);
  for (const c of ['kind', 'send_at', 'status', 'error_code', 'attempts', 'poll']) assert.ok(cols.includes(c), c);
  const indexes = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'scheduled_posts'").map((r) => r.name);
  assert.ok(indexes.includes('scheduled_posts_due') && indexes.includes('scheduled_posts_user'));
});

test('migration 99 adds saved_items and thread_user_state.reminder_at to an existing database, and runs again safely', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE saved_items');
  db.exec('ALTER TABLE thread_user_state DROP COLUMN reminder_at');
  db.exec('DELETE FROM schema_migrations WHERE version = 99');
  assert.deepEqual(migrate(db).applied, [99]);
  const cols = all<{ name: string }>(db, 'PRAGMA table_info(saved_items)').map((c) => c.name);
  for (const c of ['target_type', 'target_id', 'state', 'due_at', 'remind_at', 'reminded_at', 'completed_at']) assert.ok(cols.includes(c), c);
  assert.ok(all<{ name: string }>(db, 'PRAGMA table_info(thread_user_state)').some((c) => c.name === 'reminder_at'));
  const indexes = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'saved_items'").map((r) => r.name);
  assert.ok(indexes.includes('saved_items_list') && indexes.includes('saved_items_remind'));
  db.exec('DELETE FROM schema_migrations WHERE version = 99');
  assert.deepEqual(migrate(db).applied, [99], 'a rerun finds the table and column already there');
});

test('migration 100 adds polls, their options and votes to an existing database', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE poll_votes; DROP TABLE poll_options; DROP TABLE polls');
  db.exec('DELETE FROM schema_migrations WHERE version = 100');
  assert.deepEqual(migrate(db).applied, [100]);
  const cols = all<{ name: string }>(db, 'PRAGMA table_info(polls)').map((c) => c.name);
  for (const c of ['target_type', 'target_id', 'multiple', 'anonymous', 'add_to_summary', 'closes_at', 'closed_at']) assert.ok(cols.includes(c), c);
  const indexes = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'polls'").map((r) => r.name);
  assert.ok(indexes.includes('polls_target') && indexes.includes('polls_closing'));
});

test('migration 101 adds thread_templates and recurring_threads to an existing database', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE thread_templates');
  db.exec('DROP TABLE recurring_threads');
  db.exec('DELETE FROM schema_migrations WHERE version = 101');
  assert.deepEqual(migrate(db).applied, [101]);
  const cols = (table: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name);
  for (const c of ['channel_id', 'name', 'title', 'content', 'notify_audience', 'created_by']) assert.ok(cols('thread_templates').includes(c), c);
  for (const c of ['author_id', 'rule', 'timezone', 'starts_at', 'next_at', 'paused_reason', 'last_thread_id']) assert.ok(cols('recurring_threads').includes(c), c);
  const indexes = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('thread_templates', 'recurring_threads')").map((r) => r.name);
  for (const i of ['thread_templates_name', 'recurring_threads_due', 'recurring_threads_channel']) assert.ok(indexes.includes(i), i);
});

test('migration 102 adds follow_ups to an existing database', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE follow_ups');
  db.exec('DELETE FROM schema_migrations WHERE version = 102');
  assert.deepEqual(migrate(db).applied, [102]);
  const cols = all<{ name: string }>(db, 'PRAGMA table_info(follow_ups)').map((c) => c.name);
  for (const c of ['target_type', 'target_id', 'thread_id', 'conversation_id', 'assignee_id', 'creator_id', 'note', 'due_on', 'state', 'surfaced_on', 'source']) assert.ok(cols.includes(c), c);
  const indexes = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'follow_ups'").map((r) => r.name);
  for (const i of ['follow_ups_assignee', 'follow_ups_creator', 'follow_ups_target', 'follow_ups_thread', 'follow_ups_one_open']) assert.ok(indexes.includes(i), i);
});

test('migration 106 adds retry_at to recurring_threads, and runs again without harm', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('ALTER TABLE recurring_threads DROP COLUMN retry_at');
  for (let i = 0; i < 2; i++) {
    db.exec('DELETE FROM schema_migrations WHERE version = 106');
    assert.deepEqual(migrate(db).applied, [106]);
    assert.ok(all<{ name: string }>(db, 'PRAGMA table_info(recurring_threads)').some((c) => c.name === 'retry_at'));
  }
});

test('migration 111 adds the Twist history table to an existing database, whatever lower numbers land after it', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE twist_history');
  for (const c of ['history_checked_at', 'threads_backlog']) db.exec(`ALTER TABLE twist_sync DROP COLUMN ${c}`);
  db.exec('DELETE FROM schema_migrations WHERE version = 111');
  assert.deepEqual(migrate(db).applied, [111]);
  const cols = (t: string) => all<{ name: string }>(db, `PRAGMA table_info(${t})`).map((c) => c.name);
  assert.ok(cols('twist_history').includes('renumbered'));
  for (const c of ['history_checked_at', 'threads_backlog']) assert.ok(cols('twist_sync').includes(c), c);
  db.exec('DELETE FROM schema_migrations WHERE version = 111');
  assert.deepEqual(migrate(db).applied, [111], 'running it again does no harm');

  const dir = mkdtempSync(path.join(tmpdir(), 'late-'));
  writeFileSync(path.join(dir, '111_a.sql'), 'CREATE TABLE a (id INTEGER)');
  const late = openDb(':memory:');
  assert.deepEqual(migrate(late, { migrationsDir: dir }), { from: 0, to: 111, applied: [111] });
  writeFileSync(path.join(dir, '107_b.sql'), 'CREATE TABLE b (id INTEGER)');
  assert.deepEqual(migrate(late, { migrationsDir: dir }), { from: 111, to: 111, applied: [107] });
  assert.deepEqual(migrate(late, { migrationsDir: dir }).applied, []);
});

test('migration 118 adds the WordPress.org tables to an existing database, and they go with their team', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE wporg_posts; DROP TABLE wporg_subscriptions; DROP TABLE wporg_plugins; DELETE FROM schema_migrations WHERE version = 118');
  assert.deepEqual(migrate(db).applied, [118]);
  db.exec('DELETE FROM schema_migrations WHERE version = 118');
  assert.deepEqual(migrate(db).applied, [118], 'running it again does no harm');
  db.exec(`INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0);
    INSERT INTO users (id, email, name, kind, created_at) VALUES (1, 'a@example.com', 'A', 'human', 0);
    INSERT INTO channels (id, workspace_id, name, creator, created_at) VALUES (1, 1, 'C', 1, 0);
    INSERT INTO wporg_subscriptions (id, workspace_id, channel_id, slug, topics, reviews, user_id, created_at, updated_at) VALUES (1, 1, 1, 'x', 1, 1, 1, 0, 0);
    INSERT INTO wporg_posts (subscription_id, topic, published_at) VALUES (1, 'a', 0);
    DELETE FROM workspaces WHERE id = 1`);
  for (const table of ['wporg_subscriptions', 'wporg_posts']) assert.equal(all(db, `SELECT * FROM ${table}`).length, 0, table);
});

test('migration 120 adds the private sites table to an existing database, and its rows go with their team', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE private_sites; DELETE FROM schema_migrations WHERE version = 120');
  assert.deepEqual(migrate(db).applied, [120]);
  db.exec('DELETE FROM schema_migrations WHERE version = 120');
  assert.deepEqual(migrate(db).applied, [120], 'running it again does no harm');
  db.exec(`INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0);
    INSERT INTO private_sites (workspace_id, name, origin, token_enc, created_at) VALUES (1, 'Desk', 'https://desk.example.com', 'x', 0);
    DELETE FROM workspaces WHERE id = 1`);
  assert.equal(all(db, 'SELECT * FROM private_sites').length, 0);
});

test('migration 130 adds the GitHub event tables to an existing database, and they go with their team and threads', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TABLE github_deliveries; DROP TABLE github_items; DROP TABLE github_subscriptions; DELETE FROM schema_migrations WHERE version = 130');
  assert.deepEqual(migrate(db).applied, [130]);
  db.exec('DELETE FROM schema_migrations WHERE version = 130');
  assert.deepEqual(migrate(db).applied, [130], 'running it again does no harm');
  db.exec(`INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0);
    INSERT INTO users (id, email, name, kind, created_at) VALUES (1, 'a@example.com', 'A', 'human', 0);
    INSERT INTO channels (id, workspace_id, name, creator, created_at) VALUES (1, 1, 'C', 1, 0);
    INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (5, 1, 1, 1, 'T', '', 0, 0);
    INSERT INTO github_subscriptions (id, workspace_id, channel_id, repo, events, token_hash, secret, user_id, created_at, updated_at) VALUES (1, 1, 1, 'acme/web', '[]', 'h', 's', 1, 0, 0);
    INSERT INTO github_items (subscription_id, item, thread_id) VALUES (1, '#1', 5), (1, '#2', 6);
    INSERT INTO github_deliveries (subscription_id, delivery, digest, received_at) VALUES (1, 'a', 'b', 0);
    DELETE FROM threads WHERE id = 5`);
  assert.deepEqual(all<{ item: string }>(db, 'SELECT item FROM github_items').map((r) => r.item), ['#2']);
  db.exec('DELETE FROM workspaces WHERE id = 1');
  for (const table of ['github_subscriptions', 'github_items', 'github_deliveries']) assert.equal(all(db, `SELECT * FROM ${table}`).length, 0, table);
});

test('migrations 104 and 105 add what queued posts were made with to an existing database', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('ALTER TABLE scheduled_posts DROP COLUMN credential_id');
  for (const c of ['credential_id', 'ai', 'via_client_id']) db.exec(`ALTER TABLE recurring_threads DROP COLUMN ${c}`);
  db.exec(`INSERT INTO workspaces (id, name, created_at) VALUES (1, 'W', 0);
    INSERT INTO users (id, email, name, kind, created_at) VALUES (1, 'a@example.com', 'A', 'human', 0), (2, 'b@example.com', 'B', 'agent', 0);
    INSERT INTO channels (id, workspace_id, name, creator, created_at) VALUES (1, 1, 'C', 1, 0);
    INSERT INTO recurring_threads (id, workspace_id, channel_id, author_id, title, content, rule, timezone, starts_at, created_at, updated_at)
      VALUES (1, 1, 1, 1, 'x', 'x', '{}', 'UTC', 0, 0, 0), (2, 1, 1, 2, 'x', 'x', '{}', 'UTC', 0, 0, 0);
    DELETE FROM schema_migrations WHERE version IN (104, 105);`);
  assert.deepEqual(migrate(db).applied, [104, 105]);
  assert.deepEqual(all<{ ai: number; credential_id: number | null }>(db, 'SELECT ai, credential_id FROM recurring_threads ORDER BY id').map((r) => ({ ...r })),
    [{ ai: 0, credential_id: null }, { ai: 1, credential_id: null }]);
  assert.ok(all<{ name: string }>(db, 'PRAGMA table_info(scheduled_posts)').some((c) => c.name === 'credential_id'));
});