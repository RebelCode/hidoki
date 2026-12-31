import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { newToken } from '../../auth/crypto.ts';
import { fileRelPath } from '../../services/files.ts';
import { localHash } from '../../sync/twist/hash.ts';
import { labelNames, stripQuoteLabels } from '../../sync/twist/quote-prefix.ts';
import { WHOLE_THREAD_UNREAD } from '../../sync/twist/store.ts';
import { rememberIndexedTerms, WORKSPACE_MARK } from '../../services/search-index.ts';
import { ERASED_COLUMNS } from '../../services/erased-columns.ts';
import { all, jsonParse, now, one, run, type DB } from '../db.ts';

export type CodeMigration = { version: number; name: string; up(db: DB, ctx: { dataDir?: string }): void };

// An erased post stays blank and deleted whatever is written to it, and so does a comment added to an erased thread.
function keepErased(db: DB): void {
  const blank = (columns: Record<string, string>) => Object.entries(columns).map(([c, v]) => `${c} = ${v}`).join(', ');
  for (const [table, columns] of Object.entries(ERASED_COLUMNS)) {
    const written = Object.entries(columns).map(([c, v]) => `NEW.${c} IS NOT ${v.replaceAll('system_message', 'NEW.system_message')}`).join(' OR ');
    db.exec(`
      DROP TRIGGER IF EXISTS ${table}_stay_erased;
      CREATE TRIGGER ${table}_stay_erased AFTER UPDATE OF ${Object.keys(columns).join(', ')}, deleted ON ${table}
      WHEN NEW.erased_at IS NOT NULL AND (NEW.deleted != 1 OR ${written}) BEGIN
        UPDATE ${table} SET deleted = 1, ${blank(columns)} WHERE id = NEW.id;
      END;`);
  }
  db.exec(`
    DROP TRIGGER IF EXISTS comments_in_erased_thread;
    CREATE TRIGGER comments_in_erased_thread AFTER INSERT ON comments
    WHEN EXISTS (SELECT 1 FROM threads WHERE id = NEW.thread_id AND erased_at IS NOT NULL) BEGIN
      UPDATE comments SET deleted = 1, deleted_at = unixepoch(), erased_at = unixepoch(), ${blank(ERASED_COLUMNS.comments)} WHERE id = NEW.id;
    END;`);
}

export const codeMigrations: CodeMigration[] = [
  {
    version: 11,
    name: 'files_by_workspace',
    up(db, { dataDir }) {
      const rows = all<{ id: string; workspace_id: number | null; path: string }>(db, 'SELECT id, workspace_id, path FROM files');
      for (const f of rows) {
        const next = fileRelPath(f.workspace_id, f.id);
        if (f.path === next) continue;
        if (!dataDir) throw new Error('files_by_workspace migration needs the data directory');
        const from = path.join(dataDir, f.path);
        const to = path.join(dataDir, next);
        if (existsSync(from)) {
          mkdirSync(path.dirname(to), { recursive: true });
          renameSync(from, to);
        }
        run(db, 'UPDATE files SET path = ? WHERE id = ?', next, f.id);
      }
    },
  },
  {
    version: 22,
    name: 'twist_import_baselines',
    up(db) {
      const tables: Record<string, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };
      const rows = all<{ workspace_id: number; kind: string; source_id: number; local_id: number }>(db,
        `SELECT m.workspace_id, m.kind, m.source_id, m.local_id FROM import_id_map m
         WHERE m.source = 'twist' AND m.kind IN ('thread', 'comment', 'message') AND m.local_hash IS NULL
           AND NOT EXISTS (SELECT 1 FROM twist_outbox o WHERE o.workspace_id = m.workspace_id AND o.kind = m.kind AND o.local_id = m.local_id
             AND o.op = 'update' AND o.status NOT IN ('done', 'superseded'))`);
      for (const m of rows) {
        const row = one<Record<string, unknown>>(db, `SELECT * FROM ${tables[m.kind]} WHERE id = ?`, m.local_id);
        if (!row) continue;
        run(db, "UPDATE import_id_map SET local_hash = ? WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND source_id = ?",
          localHash(row), m.workspace_id, m.kind, m.source_id);
      }
    },
  },
  {
    version: 23,
    name: 'twist_import_state_baselines',
    up(db) {
      const rows = all<{ workspace_id: number; kind: 'thread' | 'conversation'; local_id: number; user_id: number }>(db,
        `SELECT m.workspace_id, m.kind, m.local_id, u.local_id AS user_id FROM import_id_map m
         JOIN import_id_map u ON u.source = 'twist' AND u.workspace_id = m.workspace_id AND u.kind = 'user' AND u.source_id = m.exporter
         WHERE m.source = 'twist' AND m.kind IN ('thread', 'conversation') AND m.origin IS NULL AND m.exporter IS NOT NULL`);
      for (const m of rows) {
        const conv = m.kind === 'conversation';
        const s = one<{ read: number; done: number; starred: number; muted: number | null }>(db, conv
          ? 'SELECT last_read_obj_index AS read, archived AS done, 0 AS starred, muted_until AS muted FROM conversation_users WHERE conversation_id = ? AND user_id = ?'
          : 'SELECT last_read_obj_index AS read, done, starred, muted_until AS muted FROM thread_user_state WHERE thread_id = ? AND user_id = ?',
        m.local_id, m.user_id);
        if (!s) continue;
        const read = one<{ i: number | null }>(db, conv
          ? "SELECT max(x.remote_index) AS i FROM import_id_map x JOIN conversation_messages c ON c.id = x.local_id WHERE x.source = 'twist' AND x.workspace_id = ? AND x.kind = 'message' AND c.conversation_id = ? AND c.obj_index <= ?"
          : "SELECT max(x.remote_index) AS i FROM import_id_map x JOIN comments c ON c.id = x.local_id WHERE x.source = 'twist' AND x.workspace_id = ? AND x.kind = 'comment' AND c.thread_id = ? AND c.obj_index <= ?",
        m.workspace_id, m.local_id, s.read)?.i ?? (!conv && s.read < 0 ? WHOLE_THREAD_UNREAD : -1);
        const values: Record<string, unknown> = conv
          ? { read, archived: s.done === 1 }
          : { read, done: s.done === 1, starred: s.starred === 1, muted: s.muted };
        const queued = new Set(all<{ payload: string }>(db,
          "SELECT payload FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND user_id = ? AND status IN ('pending', 'sending', 'paused')",
          m.workspace_id, m.kind + '_state', m.local_id, m.user_id).flatMap((o) => Object.keys(jsonParse<Record<string, unknown>>(o.payload, {}))
          .map((k) => ({ objIndex: 'read', mutedUntil: 'muted' })[k] ?? k)));
        const existing = jsonParse<Record<string, unknown>>(one<{ state: string }>(db,
          'SELECT state FROM twist_user_state WHERE workspace_id = ? AND user_id = ? AND kind = ? AND local_id = ?', m.workspace_id, m.user_id, m.kind, m.local_id)?.state ?? null, {});
        const state = { ...Object.fromEntries(Object.entries(values).filter(([k]) => !queued.has(k))), ...existing };
        if (!Object.keys(state).length) continue;
        run(db, 'INSERT INTO twist_user_state (workspace_id, user_id, kind, local_id, state) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET state = excluded.state',
          m.workspace_id, m.user_id, m.kind, m.local_id, JSON.stringify(state));
      }
    },
  },
  {
    version: 24,
    name: 'twist_ambiguous_thread_read_baselines',
    up(db) {
      run(db, "UPDATE twist_user_state SET state = json_remove(state, '$.read') WHERE kind = 'thread' AND json_extract(state, '$.read') = -1");
    },
  },
  {
    version: 25,
    name: 'twist_first_reply_unread_baselines',
    up(db) {
      run(db, `UPDATE twist_user_state SET state = json_remove(state, '$.read')
        WHERE kind = 'thread' AND json_extract(state, '$.read') = ? AND local_id IN (SELECT id FROM threads WHERE last_obj_index > 0)`, WHOLE_THREAD_UNREAD);
    },
  },
  {
    // Was 0034_credential_lifecycle.sql; a code migration so it can rerun over a schema that
    // already has its columns (SQLite has no ADD COLUMN IF NOT EXISTS).
    version: 34,
    name: 'credential_lifecycle',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('sessions', 'reauth_at')) db.exec('ALTER TABLE sessions ADD COLUMN reauth_at INTEGER');
      // /me/tokens, password changes and resets now write credentials directly, so the P1 mirror goes.
      // api_tokens keeps its rows for history; nothing reads it any more.
      db.exec('DROP TRIGGER IF EXISTS api_tokens_credentials_insert');
      db.exec('DROP TRIGGER IF EXISTS api_tokens_credentials_delete');
      // Push devices registered through a legacy token follow that credential. No foreign key:
      // revocation sets revoked_at rather than deleting, and the revoke path removes the devices.
      if (!has('push_subscriptions', 'credential_id')) db.exec('ALTER TABLE push_subscriptions ADD COLUMN credential_id INTEGER');
      db.exec(`UPDATE push_subscriptions SET credential_id = (
        SELECT c.id FROM api_tokens a JOIN credentials c ON c.token_hash = a.token_hash AND c.legacy = 1 WHERE a.id = push_subscriptions.api_token_id
      ) WHERE api_token_id IS NOT NULL AND credential_id IS NULL`);
      db.exec('CREATE INDEX IF NOT EXISTS push_subscriptions_credential ON push_subscriptions(credential_id) WHERE credential_id IS NOT NULL');
      // Unprefixed tokens stop working 90 days after this ships (API-SPEC 3.2). An operator can move it.
      db.exec("INSERT OR IGNORE INTO settings (key, value) VALUES ('legacy_token_cutoff', CAST(CAST(strftime('%s', 'now') AS INTEGER) + 90 * 86400 AS TEXT))");
    },
  },
  {
    // Agent identity (API-SPEC 3.2, P6). A code migration for the same reason as 34.
    version: 38,
    name: 'agents',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('users', 'kind')) {
        db.exec("ALTER TABLE users ADD COLUMN kind TEXT NOT NULL DEFAULT 'human' CHECK (kind IN ('human', 'agent', 'integration'))");
      }
      // Twist-imported bots post but hold no credentials: integrations. The importer still writes
      // only bot, so the triggers keep kind in step with it.
      db.exec("UPDATE users SET kind = 'integration' WHERE bot = 1 AND kind = 'human'");
      db.exec(`CREATE TRIGGER IF NOT EXISTS users_kind_from_bot_insert AFTER INSERT ON users WHEN NEW.bot = 1 AND NEW.kind = 'human' BEGIN
        UPDATE users SET kind = 'integration' WHERE id = NEW.id;
      END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS users_kind_from_bot_update AFTER UPDATE OF bot ON users WHEN NEW.bot = 1 AND NEW.kind = 'human' BEGIN
        UPDATE users SET kind = 'integration' WHERE id = NEW.id;
      END`);
      for (const [name, event] of [['users_bot_from_kind_insert', 'INSERT'], ['users_bot_from_kind_update', 'UPDATE OF kind']]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON users WHEN NEW.kind != 'human' AND NEW.bot = 0 BEGIN
          UPDATE users SET bot = 1 WHERE id = NEW.id;
        END`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS agents (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
        description TEXT NOT NULL DEFAULT '',
        model_label TEXT NOT NULL DEFAULT '',
        homepage_url TEXT,
        delivery TEXT NOT NULL DEFAULT 'pull',
        mention_policy TEXT NOT NULL DEFAULT 'anyone' CHECK (mention_policy IN ('anyone', 'members', 'owner')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
        budget TEXT,
        created_by INTEGER,
        created_at INTEGER NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS agents_workspace ON agents(workspace_id)');
      db.exec('CREATE INDEX IF NOT EXISTS agents_owner ON agents(owner_id) WHERE owner_id IS NOT NULL');
      // Per-post AI authorship: an assistant writing as a person still carries the badge and its app.
      for (const table of ['threads', 'comments', 'conversation_messages']) {
        if (!has(table, 'ai')) db.exec(`ALTER TABLE ${table} ADD COLUMN ai INTEGER NOT NULL DEFAULT 0`);
        if (!has(table, 'via_client_id')) db.exec(`ALTER TABLE ${table} ADD COLUMN via_client_id INTEGER`);
      }
    },
  },
  {
    // P10 follow-up: an endpoint carries its creator's reach (read scopes and channel list), so a
    // narrow key can't create an endpoint that sees more than the key does. Endpoints made before
    // this get no scopes and deliver nothing until recreated, rather than their owner's whole view.
    version: 43,
    name: 'webhook_endpoint_reach',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('webhook_endpoints', 'scopes')) db.exec("ALTER TABLE webhook_endpoints ADD COLUMN scopes TEXT NOT NULL DEFAULT ''");
      if (!has('webhook_endpoints', 'channel_ids')) db.exec('ALTER TABLE webhook_endpoints ADD COLUMN channel_ids TEXT');
      db.exec('DROP TRIGGER IF EXISTS webhook_deliveries_enqueue');
      db.exec(`CREATE TRIGGER webhook_deliveries_enqueue AFTER INSERT ON events WHEN NEW.workspace_id IS NOT NULL BEGIN
        INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, next_attempt_at, created_at, updated_at)
        SELECT e.id, NEW.id, NEW.type, NEW.created_at, NEW.created_at, NEW.created_at
        FROM webhook_endpoints e
        JOIN workspace_users wu ON wu.workspace_id = e.workspace_id AND wu.user_id = e.owner_user_id AND wu.removed = 0
        JOIN users u ON u.id = e.owner_user_id AND u.removed = 0
        WHERE e.workspace_id = NEW.workspace_id AND e.status = 'enabled' AND e.scopes != ''
          AND (e.channel_ids IS NULL OR EXISTS (SELECT 1 FROM json_each(e.channel_ids) ch WHERE ch.value = NEW.channel_id))
          AND EXISTS (SELECT 1 FROM json_each(e.types) t WHERE t.value = NEW.type
            OR (substr(t.value, -2) = '.*' AND substr(NEW.type, 1, length(t.value) - 1) = substr(t.value, 1, length(t.value) - 1)))
          AND (
            EXISTS (SELECT 1 FROM json_each(NEW.audience, '$.users') x WHERE x.value = e.owner_user_id)
            OR EXISTS (SELECT 1 FROM channels c WHERE c.id = json_extract(NEW.audience, '$.channel')
              AND ((c.public = 1 AND wu.role != 'GUEST')
                OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = e.owner_user_id)))
            OR EXISTS (SELECT 1 FROM conversation_users cu WHERE cu.conversation_id = json_extract(NEW.audience, '$.conversation')
              AND cu.user_id = e.owner_user_id)
            OR json_extract(NEW.audience, '$.workspace') = NEW.workspace_id
          )
        ON CONFLICT (endpoint_id, event_id) DO NOTHING;
      END`);
    },
  },
  {
    // An endpoint remembers the stored credential that created it, so it stops when that credential
    // (and every rotation of it) is revoked or expires. Endpoints from before this have none.
    version: 48,
    name: 'webhook_endpoint_credential',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('webhook_endpoints', 'credential_id')) db.exec('ALTER TABLE webhook_endpoints ADD COLUMN credential_id INTEGER');
      db.exec('CREATE INDEX IF NOT EXISTS webhook_endpoints_credential ON webhook_endpoints(credential_id) WHERE credential_id IS NOT NULL');
    },
  },
  {
    // The butler: audit rows name the surface a change came through (the butler, or an MCP client),
    // and a confirmed plan's nonce is spent once, so a signed plan can't run twice. 51, because
    // fix/hosted-guard ships its own 50; the guards below make a rerun harmless.
    version: 51,
    name: 'butler',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('audit_log', 'via')) db.exec('ALTER TABLE audit_log ADD COLUMN via TEXT');
      // The plan a step ran from, and an ask's metadata (backend, rounds, outcome; never its text).
      if (!has('audit_log', 'plan_id')) db.exec('ALTER TABLE audit_log ADD COLUMN plan_id TEXT');
      if (!has('audit_log', 'detail')) db.exec('ALTER TABLE audit_log ADD COLUMN detail TEXT');
      db.exec(`CREATE TABLE IF NOT EXISTS butler_plan_nonces (
        nonce TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS butler_plan_nonces_expiry ON butler_plan_nonces(expires_at)');
      // Asks per day, by scope: 'w:<workspace>' and 'u:<workspace>:<person>'.
      db.exec('CREATE TABLE IF NOT EXISTS butler_ask_counts (scope TEXT NOT NULL, day TEXT NOT NULL, asks INTEGER NOT NULL, PRIMARY KEY (scope, day))');
    },
  },
  {
    // A person's Do Not Disturb schedule as JSON ({ daily: { start, end } | null, offDays }), read
    // in their own timezone. Null means none.
    version: 52,
    name: 'users_dnd',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(users)').some((c) => c.name === 'dnd');
      if (!has) db.exec('ALTER TABLE users ADD COLUMN dnd TEXT');
    },
  },
  {
    // API-SPEC 3.6: a version per stored object, for ETags and If-Match. Triggers raise it when a
    // covered column really changes (or membership does), so every write path counts, the Twist
    // sync and the compat routes included. Per-viewer state and counters don't move it.
    version: 53,
    name: 'object_versions',
    up(db) {
      const covered: Record<string, { key: string; columns: string[]; members?: string }> = {
        threads: { key: 'id', columns: ['title', 'content', 'attachments', 'pinned', 'closed', 'channel_id', 'deleted', 'recipients', 'groups', 'actions'] },
        comments: { key: 'id', columns: ['content', 'attachments', 'deleted', 'conclusion', 'recipients', 'groups'] },
        conversation_messages: { key: 'id', columns: ['content', 'attachments', 'deleted'] },
        channels: { key: 'id', columns: ['name', 'description', 'public', 'archived', 'color', 'icon', 'default_recipients', 'default_groups', 'use_default_recipients'], members: 'channel_members.channel_id' },
        conversations: { key: 'id', columns: ['title', 'private'], members: 'conversation_users.conversation_id' },
        groups: { key: 'id', columns: ['name', 'description'], members: 'group_members.group_id' },
        agents: { key: 'user_id', columns: ['description', 'model_label', 'homepage_url', 'delivery', 'mention_policy', 'status', 'budget'] },
      };
      for (const [table, { key, columns, members }] of Object.entries(covered)) {
        if (!all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === 'version')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN version INTEGER NOT NULL DEFAULT 1`);
        }
        const changed = columns.map((col) => `NEW.${col} IS NOT OLD.${col}`).join(' OR ');
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_version AFTER UPDATE OF ${columns.join(', ')} ON ${table}
          WHEN NEW.version = OLD.version AND (${changed}) BEGIN
            UPDATE ${table} SET version = OLD.version + 1 WHERE ${key} = NEW.${key};
          END`);
        if (!members) continue;
        const [memberTable, fk] = members.split('.') as [string, string];
        for (const [event, row] of [['INSERT', 'NEW'], ['DELETE', 'OLD']]) {
          db.exec(`CREATE TRIGGER IF NOT EXISTS ${memberTable}_${event.toLowerCase()}_version AFTER ${event} ON ${memberTable} BEGIN
            UPDATE ${table} SET version = version + 1 WHERE id = ${row}.${fk};
          END`);
        }
      }
    },
  },
  {
    // Phase 2 admin webhooks (API-SPEC 3.10): an endpoint is 'owned' (Phase 1, its owner's view),
    // 'workspace' (an admin's, limited to the channels in channel_ids and the conversations in
    // conversation_ids it was granted) or 'legacy' (an outgoing webhook moved onto durable delivery,
    // keeping its old body and signature). payload 'full' adds the object to the thin envelope. A
    // manual redelivery is one attempt. outgoing_webhooks.migrated_to marks a moved hook.
    version: 54,
    name: 'admin_webhook_endpoints',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('webhook_endpoints', 'kind')) db.exec("ALTER TABLE webhook_endpoints ADD COLUMN kind TEXT NOT NULL DEFAULT 'owned'");
      if (!has('webhook_endpoints', 'conversation_ids')) db.exec('ALTER TABLE webhook_endpoints ADD COLUMN conversation_ids TEXT');
      if (!has('webhook_endpoints', 'payload')) db.exec("ALTER TABLE webhook_endpoints ADD COLUMN payload TEXT NOT NULL DEFAULT 'thin'");
      if (!has('webhook_deliveries', 'manual')) db.exec('ALTER TABLE webhook_deliveries ADD COLUMN manual INTEGER NOT NULL DEFAULT 0');
      if (!has('outgoing_webhooks', 'migrated_to')) db.exec('ALTER TABLE outgoing_webhooks ADD COLUMN migrated_to INTEGER');
      db.exec('DROP TRIGGER IF EXISTS webhook_deliveries_enqueue');
      db.exec(`CREATE TRIGGER webhook_deliveries_enqueue AFTER INSERT ON events WHEN NEW.workspace_id IS NOT NULL BEGIN
        INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, next_attempt_at, created_at, updated_at)
        SELECT e.id, NEW.id, NEW.type, NEW.created_at, NEW.created_at, NEW.created_at
        FROM webhook_endpoints e
        JOIN workspace_users wu ON wu.workspace_id = e.workspace_id AND wu.user_id = e.owner_user_id AND wu.removed = 0
        JOIN users u ON u.id = e.owner_user_id AND u.removed = 0
        WHERE e.workspace_id = NEW.workspace_id AND e.status = 'enabled' AND e.scopes != ''
          AND EXISTS (SELECT 1 FROM json_each(e.types) t WHERE t.value = NEW.type
            OR (substr(t.value, -2) = '.*' AND substr(NEW.type, 1, length(t.value) - 1) = substr(t.value, 1, length(t.value) - 1)))
          AND (
            (e.kind = 'owned'
              AND (e.channel_ids IS NULL OR EXISTS (SELECT 1 FROM json_each(e.channel_ids) ch WHERE ch.value = NEW.channel_id))
              AND (
                EXISTS (SELECT 1 FROM json_each(NEW.audience, '$.users') x WHERE x.value = e.owner_user_id)
                OR EXISTS (SELECT 1 FROM channels c WHERE c.id = json_extract(NEW.audience, '$.channel')
                  AND ((c.public = 1 AND wu.role != 'GUEST')
                    OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = e.owner_user_id)))
                OR EXISTS (SELECT 1 FROM conversation_users cu WHERE cu.conversation_id = json_extract(NEW.audience, '$.conversation')
                  AND cu.user_id = e.owner_user_id)
                OR json_extract(NEW.audience, '$.workspace') = NEW.workspace_id
              ))
            OR (e.kind = 'workspace' AND wu.role = 'ADMIN' AND CASE
              WHEN NEW.channel_id IS NOT NULL THEN EXISTS (SELECT 1 FROM json_each(e.channel_ids) g WHERE g.value = NEW.channel_id)
              WHEN NEW.conversation_id IS NOT NULL THEN EXISTS (SELECT 1 FROM json_each(e.conversation_ids) g WHERE g.value = NEW.conversation_id)
              ELSE json_extract(NEW.audience, '$.workspace') = NEW.workspace_id END)
            OR (e.kind = 'legacy' AND wu.role = 'ADMIN' AND (
              EXISTS (SELECT 1 FROM channels c WHERE c.id = json_extract(NEW.audience, '$.channel')
                AND (c.public = 1 OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = e.owner_user_id)))
              OR EXISTS (SELECT 1 FROM conversation_users cu WHERE cu.conversation_id = json_extract(NEW.audience, '$.conversation')
                AND cu.user_id = e.owner_user_id)))
          )
        ON CONFLICT (endpoint_id, event_id) DO NOTHING;
      END`);
    },
  },
  {
    // API-SPEC 3.8: one job resource for work slower than a request (exports, Twist imports). Import
    // rows move across with their ids, so /import-jobs/:id keeps answering for jobs already started.
    // AUTOINCREMENT, so a pruned id is never handed out again.
    version: 55,
    name: 'jobs',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        progress TEXT NOT NULL DEFAULT '{}',
        error TEXT,
        result_path TEXT,
        result_name TEXT,
        result_size INTEGER,
        expires_at INTEGER,
        created_by INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        cancel_requested_at INTEGER
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS jobs_workspace_kind ON jobs(workspace_id, kind, status)');
      db.exec('CREATE INDEX IF NOT EXISTS jobs_creator ON jobs(created_by, kind, status)');
      db.exec('CREATE INDEX IF NOT EXISTS jobs_expiry ON jobs(expires_at) WHERE result_path IS NOT NULL');
      db.exec(`INSERT OR IGNORE INTO jobs (id, workspace_id, kind, status, progress, error, created_by, created_at, started_at, finished_at)
        SELECT id, workspace_id,
          CASE coalesce(json_extract(progress, '$.scope'), 'workspace') WHEN 'conversations' THEN 'import.twist_conversations' ELSE 'import.twist' END,
          status, progress, error, created_by, created_at, created_at, finished_at
        FROM import_jobs`);
    },
  },
  {
    // Phase 2 approval policy kinds (API-SPEC 3.12): agents asking before deleting, moving, changing
    // a channel or inviting, on one place or across the workspace. SQLite can't change a CHECK, so
    // the table is rebuilt with its ids and its AUTOINCREMENT high-water mark: an approval names its
    // policy by id, and a deleted policy's id must never come back.
    version: 56,
    name: 'approval_policy_kinds',
    up(db) {
      const current = one<{ sql: string }>(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_policies'")?.sql;
      if (!current || current.includes('agent_invite')) return;
      const seq = one<{ seq: number }>(db, "SELECT seq FROM sqlite_sequence WHERE name = 'approval_policies'")?.seq ?? 0;
      db.exec('DROP TABLE IF EXISTS approval_policies_next');
      db.exec(`CREATE TABLE approval_policies_next (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        kind TEXT NOT NULL DEFAULT 'agent_post' CHECK (kind IN ('agent_post', 'agent_delete', 'agent_move', 'agent_channel', 'agent_invite')),
        channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        approvers TEXT NOT NULL DEFAULT '{"admins":true}',
        created_by INTEGER,
        created_at INTEGER NOT NULL,
        CHECK (channel_id IS NULL OR conversation_id IS NULL),
        CHECK (kind != 'agent_post' OR channel_id IS NOT NULL OR conversation_id IS NOT NULL),
        CHECK (kind != 'agent_invite' OR (channel_id IS NULL AND conversation_id IS NULL))
      )`);
      db.exec(`INSERT INTO approval_policies_next (id, workspace_id, kind, channel_id, conversation_id, approvers, created_by, created_at)
        SELECT id, workspace_id, kind, channel_id, conversation_id, approvers, created_by, created_at FROM approval_policies`);
      db.exec('DROP TABLE approval_policies');
      db.exec('ALTER TABLE approval_policies_next RENAME TO approval_policies');
      const kept = one<{ seq: number }>(db, "SELECT seq FROM sqlite_sequence WHERE name = 'approval_policies'")?.seq ?? 0;
      run(db, "DELETE FROM sqlite_sequence WHERE name = 'approval_policies'");
      run(db, "INSERT INTO sqlite_sequence (name, seq) VALUES ('approval_policies', ?)", Math.max(seq, kept));
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS approval_policies_channel ON approval_policies(kind, channel_id) WHERE channel_id IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS approval_policies_conversation ON approval_policies(kind, conversation_id) WHERE conversation_id IS NOT NULL');
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS approval_policies_workspace_wide ON approval_policies(kind, workspace_id)
        WHERE channel_id IS NULL AND conversation_id IS NULL`);
      db.exec('CREATE INDEX IF NOT EXISTS approval_policies_workspace ON approval_policies(workspace_id)');
    },
  },
  {
    // API-SPEC 3.12 structured parts and 3.7 budgets. parts is nullable JSON beside the Markdown
    // content, and is covered by the object version so an interaction can be bound to the version
    // it was clicked on. An interaction is a person's click on an agent's button or select.
    // budget_usage holds the measured spend per subject ('agent:<id>' or 'workspace:<id>') and
    // period ('day:YYYY-MM-DD' or 'month:YYYY-MM', UTC); warned marks the 80% notice as sent.
    version: 57,
    name: 'parts_interactions_budgets',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      const covered: Record<string, string[]> = {
        threads: ['title', 'content', 'attachments', 'pinned', 'closed', 'channel_id', 'deleted', 'recipients', 'groups', 'actions', 'parts'],
        comments: ['content', 'attachments', 'deleted', 'conclusion', 'recipients', 'groups', 'parts'],
        conversation_messages: ['content', 'attachments', 'deleted', 'parts'],
      };
      for (const [table, columns] of Object.entries(covered)) {
        if (!has(table, 'parts')) db.exec(`ALTER TABLE ${table} ADD COLUMN parts TEXT`);
        const changed = columns.map((col) => `NEW.${col} IS NOT OLD.${col}`).join(' OR ');
        db.exec(`DROP TRIGGER IF EXISTS ${table}_version`);
        db.exec(`CREATE TRIGGER ${table}_version AFTER UPDATE OF ${columns.join(', ')} ON ${table}
          WHEN NEW.version = OLD.version AND (${changed}) BEGIN
            UPDATE ${table} SET version = OLD.version + 1 WHERE id = NEW.id;
          END`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS interactions (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message')),
        target_id INTEGER NOT NULL,
        target_version INTEGER NOT NULL,
        action_id TEXT NOT NULL,
        value TEXT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        agent_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'error')),
        message TEXT,
        created_at INTEGER NOT NULL,
        responded_at INTEGER
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS interactions_target ON interactions(target_type, target_id)');
      db.exec('CREATE INDEX IF NOT EXISTS interactions_agent ON interactions(agent_user_id, created_at)');
      db.exec(`CREATE TABLE IF NOT EXISTS budget_usage (
        subject TEXT NOT NULL,
        period TEXT NOT NULL,
        units INTEGER NOT NULL DEFAULT 0,
        posts INTEGER NOT NULL DEFAULT 0,
        warned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (subject, period)
      ) WITHOUT ROWID`);
    },
  },
  {
    // Phase 2 OAuth (API-SPEC 3.2): an app installed as an agent records its app on the agent, one
    // install per app per workspace, and a registered app may hold a client secret (hashed) for
    // the client credentials grant.
    version: 58,
    name: 'oauth_agent_installs',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('agents', 'client_id')) db.exec('ALTER TABLE agents ADD COLUMN client_id INTEGER');
      if (!has('oauth_clients', 'secret_hash')) db.exec('ALTER TABLE oauth_clients ADD COLUMN secret_hash TEXT');
      if (!has('oauth_clients', 'secret_created_at')) db.exec('ALTER TABLE oauth_clients ADD COLUMN secret_created_at INTEGER');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS agents_app_install ON agents(workspace_id, client_id) WHERE client_id IS NOT NULL');
      // Each incoming webhook posts as its own integration user rather than as the admin who made
      // it. Existing hooks get theirs here; what they posted before keeps its author.
      if (!has('incoming_webhooks', 'user_id')) db.exec('ALTER TABLE incoming_webhooks ADD COLUMN user_id INTEGER');
      for (const h of all<{ id: number; workspace_id: number; name: string; created_at: number }>(db,
        'SELECT id, workspace_id, name, created_at FROM incoming_webhooks WHERE user_id IS NULL')) {
        const id = one<{ id: number }>(db, 'SELECT coalesce(max(id), 0) + 1 AS id FROM users')!.id;
        run(db, "INSERT INTO users (id, email, name, short_name, password_hash, bot, kind, created_at) VALUES (?, ?, ?, ?, NULL, 1, 'integration', ?)",
          id, `integration-${id}@integrations.invalid`, h.name, h.name.split(/\s+/)[0] || h.name, h.created_at);
        run(db, "INSERT OR IGNORE INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'GUEST', ?)", h.workspace_id, id, h.created_at);
        run(db, 'UPDATE incoming_webhooks SET user_id = ? WHERE id = ?', id, h.id);
      }
    },
  },
  {
    // Per-person custom shortcuts (BUTLER.md, "Custom shortcuts"): keys bound to a built-in action, a
    // place or a routine of butler steps (target is JSON).
    version: 59,
    name: 'shortcuts',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS shortcuts (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        workspace_id INTEGER NOT NULL,
        keys TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (user_id, workspace_id, keys)
      )`);
    },
  },
  {
    // Security review 2026-11-24, MEDIUM 3: an import's placeholder held the person's real, unproven
    // email in users.email, so whichever tenant imported them first got them when they reset, took
    // an invite or synced. The real email is now only a claim, bound once they prove it. Placeholders
    // already on disk move to the same shape and are marked claim_legacy: only those still claim by
    // reset link (a single-tenant install); new ones are claimed by an invite.
    version: 60,
    name: 'import_claim_email',
    up(db) {
      const has = (column: string) => all<{ name: string }>(db, 'PRAGMA table_info(users)').some((c) => c.name === column);
      if (!has('claim_email')) db.exec('ALTER TABLE users ADD COLUMN claim_email TEXT COLLATE NOCASE');
      if (!has('claim_legacy')) db.exec('ALTER TABLE users ADD COLUMN claim_legacy INTEGER NOT NULL DEFAULT 0');
      db.exec('CREATE INDEX IF NOT EXISTS users_claim_email ON users(claim_email) WHERE claim_email IS NOT NULL');
      const free = (email: string) => !one(db, 'SELECT 1 FROM users WHERE email = ?', email);
      const scoped = (userId: number) => {
        const m = one<{ source_id: number; workspace_id: number }>(db,
          "SELECT source_id, workspace_id FROM import_id_map WHERE source = 'twist' AND kind = 'user' AND local_id = ? ORDER BY created DESC, workspace_id LIMIT 1", userId);
        const email = m ? 'twist-user-' + m.source_id + '-w' + m.workspace_id + '@import.invalid' : null;
        return email && free(email) ? email : 'claim-user-' + userId + '@import.invalid';
      };
      for (const u of all<{ id: number; email: string }>(db,
        "SELECT id, email FROM users WHERE pending = 1 AND password_hash IS NULL AND email NOT LIKE '%.invalid'")) {
        run(db, 'UPDATE users SET claim_email = ?, claim_legacy = 1, email = ? WHERE id = ?', u.email.trim().toLowerCase(), scoped(u.id), u.id);
      }
      for (const u of all<{ id: number; email: string }>(db, "SELECT id, email FROM users WHERE pending = 1 AND email LIKE 'user-%@import.invalid'")) {
        const twistId = /^user-(\d+)@import\.invalid$/i.exec(u.email)?.[1];
        const ws = all<{ workspace_id: number }>(db, 'SELECT workspace_id FROM workspace_users WHERE user_id = ?', u.id);
        if (!twistId || ws.length !== 1) continue;
        const email = 'twist-user-' + twistId + '-w' + ws[0]!.workspace_id + '@import.invalid';
        if (free(email)) run(db, 'UPDATE users SET email = ? WHERE id = ?', email, u.id);
      }
    },
  },
  {
    // When a connected person's whole Twist DM history last finished coming over. NULL means the
    // next sync cycle reads it, archived conversations included; connecting again resets it.
    version: 61,
    name: 'twist_user_dms_import',
    up(db) {
      if (!all<{ name: string }>(db, 'PRAGMA table_info(twist_user_tokens)').some((c) => c.name === 'dms_imported_at')) {
        db.exec('ALTER TABLE twist_user_tokens ADD COLUMN dms_imported_at INTEGER');
      }
    },
  },
  {
    // When the sync last applied an edit from Twist, in this server's time. Twist's own edit time can
    // be missing or old; the Twist file backfill counts a post as written then.
    version: 62,
    name: 'import_id_map_remote_changed_at',
    up(db) {
      if (!all<{ name: string }>(db, 'PRAGMA table_info(import_id_map)').some((c) => c.name === 'remote_changed_at')) {
        db.exec('ALTER TABLE import_id_map ADD COLUMN remote_changed_at INTEGER');
      }
    },
  },
  {
    // Posts the two-way sync brought over from Twist lost the mark that an attachment is a Twist upload
    // (pull.ts keepUploadMark), so the Twist file backfill skipped their files. An attachment with a
    // size, no local file and a files.twist.com URL on such a post is an upload: links arrive with size 0.
    version: 63,
    name: 'twist_sync_upload_mark',
    up(db) {
      const twistFile = (url: unknown) => {
        try {
          return typeof url === 'string' && new URL(url).hostname === 'files.twist.com';
        } catch {
          return false;
        }
      };
      for (const [kind, table] of [['thread', 'threads'], ['comment', 'comments'], ['message', 'conversation_messages']] as const) {
        const rows = all<{ id: number; attachments: string }>(db,
          `SELECT p.id, p.attachments FROM ${table} p JOIN import_id_map m ON m.source = 'twist' AND m.kind = ? AND m.local_id = p.id
           WHERE m.origin = 'twist' AND p.attachments LIKE '%files.twist.com%'`, kind);
        for (const r of rows) {
          const list = jsonParse<Record<string, unknown>[]>(r.attachments, []);
          let changed = false;
          const next = list.map((a) => {
            if (!a || a.remote === true || a.fileId || !(typeof a.size === 'number' && a.size > 0) || !twistFile(a.url)) return a;
            changed = true;
            return { ...a, remote: true };
          });
          if (changed) run(db, `UPDATE ${table} SET attachments = ? WHERE id = ?`, JSON.stringify(next), r.id);
        }
      }
    },
  },
  {
    // Twist's profile details: an About text, free-form Contact info, and whether the email shows on
    // your profile.
    version: 64,
    name: 'users_profile_details',
    up(db) {
      const cols = all<{ name: string }>(db, 'PRAGMA table_info(users)').map((c) => c.name);
      if (!cols.includes('about')) db.exec("ALTER TABLE users ADD COLUMN about TEXT NOT NULL DEFAULT ''");
      if (!cols.includes('contact')) db.exec("ALTER TABLE users ADD COLUMN contact TEXT NOT NULL DEFAULT ''");
      if (!cols.includes('display_email')) db.exec('ALTER TABLE users ADD COLUMN display_email INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    // Twist's Security settings: stop members inviting people, stop them inviting guests, and stop them
    // installing integrations. Inviting and installing stay admin-only until an admin turns them off,
    // which is what every team does today.
    version: 66,
    name: 'workspace_security',
    up(db) {
      const has = (column: string) => all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').some((c) => c.name === column);
      if (!has('prevent_invites')) db.exec('ALTER TABLE workspaces ADD COLUMN prevent_invites INTEGER NOT NULL DEFAULT 1');
      if (!has('prevent_guests')) db.exec('ALTER TABLE workspaces ADD COLUMN prevent_guests INTEGER NOT NULL DEFAULT 0');
      if (!has('prevent_integrations')) db.exec('ALTER TABLE workspaces ADD COLUMN prevent_integrations INTEGER NOT NULL DEFAULT 1');
    },
  },
  {
    // Twist's shareable team invite link: one reusable token per team, which an admin can reset. It's
    // kept as the token itself, not a hash, because the settings page shows the link again.
    version: 67,
    name: 'workspace_invite_link',
    up(db) {
      if (!all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').some((c) => c.name === 'invite_link_token')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN invite_link_token TEXT');
      }
      for (const w of all<{ id: number }>(db, 'SELECT id FROM workspaces WHERE invite_link_token IS NULL')) {
        run(db, 'UPDATE workspaces SET invite_link_token = ? WHERE id = ?', newToken(), w.id);
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_link ON workspaces(invite_link_token)');
    },
  },
  {
    // Twist's "Add to channels" on an invite: the channels the person joins when they accept.
    version: 68,
    name: 'invites_channel_ids',
    up(db) {
      if (!all<{ name: string }>(db, 'PRAGMA table_info(invites)').some((c) => c.name === 'channel_ids')) {
        db.exec("ALTER TABLE invites ADD COLUMN channel_ids TEXT NOT NULL DEFAULT '[]'");
      }
    },
  },
  {
    // The post a queued digest row is about, so the digest can leave it out once the post is deleted.
    version: 71,
    name: 'notification_digest_target',
    up(db) {
      const has = (column: string) => all<{ name: string }>(db, 'PRAGMA table_info(notification_digest)').some((c) => c.name === column);
      if (!has('target_type')) db.exec('ALTER TABLE notification_digest ADD COLUMN target_type TEXT');
      if (!has('target_id')) db.exec('ALTER TABLE notification_digest ADD COLUMN target_id INTEGER');
    },
  },
  {
    // Twist's interface language. users.lang defaults to 'en', so it can't say whether anyone chose it:
    // lang_set marks a deliberate choice, and the web app picks the browser's language until one exists.
    // Anyone already on another language chose it.
    version: 74,
    name: 'users_lang_set',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(users)').some((c) => c.name === 'lang_set');
      if (!has) db.exec('ALTER TABLE users ADD COLUMN lang_set INTEGER NOT NULL DEFAULT 0');
      db.exec("UPDATE users SET lang_set = 1 WHERE lang <> 'en' AND lang_set = 0");
    },
  },
  {
    // Hosted billing: a workspace's Stripe subscription, trial and seat count, and the Stripe events
    // already handled. Self-hosted servers carry the columns unused; billing stays off without its settings.
    version: 75,
    name: 'billing',
    up(db) {
      const has = (column: string) => all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').some((c) => c.name === column);
      const columns: [string, string][] = [
        ['billing_status', 'TEXT'],
        ['trial_ends_at', 'INTEGER'],
        ['current_period_end', 'INTEGER'],
        ['past_due_since', 'INTEGER'],
        ['stripe_customer_id', 'TEXT'],
        ['stripe_subscription_id', 'TEXT'],
        ['stripe_item_id', 'TEXT'],
        ['billing_seats', 'INTEGER NOT NULL DEFAULT 0'],
        ['billing_event_at', 'INTEGER NOT NULL DEFAULT 0'],
        ['checkout_session_id', 'TEXT'],
        ['checkout_expires_at', 'INTEGER'],
      ];
      for (const [column, type] of columns) if (!has(column)) db.exec(`ALTER TABLE workspaces ADD COLUMN ${column} ${type}`);
      // Webhooks find the workspace by these ids, so each one belongs to one workspace at most.
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS workspaces_stripe_customer ON workspaces(stripe_customer_id) WHERE stripe_customer_id IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS workspaces_stripe_subscription ON workspaces(stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS workspaces_checkout_session ON workspaces(checkout_session_id) WHERE checkout_session_id IS NOT NULL');
      db.exec('CREATE TABLE IF NOT EXISTS stripe_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, processed_at INTEGER NOT NULL)');
    },
  },
  {
    // A closing comment that is the thread's summary: the model drafts it and the person who closes the
    // thread keeps or edits it. Marked so it shows set apart and is easy to find.
    version: 76,
    name: 'comment_summary',
    up(db) {
      if (!all<{ name: string }>(db, 'PRAGMA table_info(comments)').some((c) => c.name === 'summary')) {
        db.exec('ALTER TABLE comments ADD COLUMN summary INTEGER NOT NULL DEFAULT 0');
      }
    },
  },
  {
    // When an approved call reached an outside service (GitHub, Notion). Such a run never runs again.
    version: 83,
    name: 'approvals_outside_at',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(approvals)').some((c) => c.name === 'outside_at');
      if (!has) db.exec('ALTER TABLE approvals ADD COLUMN outside_at INTEGER');
    },
  },
  {
    // Search lookups scoped by the index itself: each row gains its workspace as a token in a new
    // `workspace` column, so FTS5 skips other workspaces' rows instead of a join filtering them out
    // after a capped scan. FTS5 can't add a column, so the index is rebuilt (same rowids) and swapped
    // in. Spellings and splits come from each workspace's own word list, counted here from the index,
    // and search_refs maps each post to its index row so a post can leave the index by rowid.
    version: 85,
    name: 'search_workspace_scope',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(search)').some((c) => c.name === 'workspace');
      if (!has) {
        db.exec('DROP TABLE IF EXISTS search_next');
        db.exec(`CREATE VIRTUAL TABLE search_next USING fts5(
          kind UNINDEXED, ref_id UNINDEXED, workspace_id UNINDEXED, scope_id UNINDEXED, title, body, workspace,
          tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')`);
        run(db, `INSERT INTO search_next (rowid, kind, ref_id, workspace_id, scope_id, title, body, workspace)
          SELECT id, c0, c1, c2, c3, c4, c5, CASE WHEN c2 IS NULL THEN NULL ELSE ? || c2 END FROM search_content`, WORKSPACE_MARK);
        db.exec('DROP TABLE search');
        db.exec('ALTER TABLE search_next RENAME TO search');
      }
      db.exec('DROP TABLE IF EXISTS search_refs');
      db.exec('CREATE TABLE search_refs (kind TEXT NOT NULL, ref_id INTEGER NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (kind, ref_id, rid)) WITHOUT ROWID');
      db.exec(`INSERT OR IGNORE INTO search_refs (kind, ref_id, rid)
        SELECT c0, CAST(c1 AS INTEGER), id FROM search_content WHERE c0 IS NOT NULL AND c1 IS NOT NULL`);
      db.exec('DROP TABLE IF EXISTS search_terms');
      db.exec(`CREATE TABLE search_terms (workspace_id INTEGER NOT NULL, term TEXT NOT NULL, docs INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, term)) WITHOUT ROWID`);
      rememberIndexedTerms(db);
    },
  },
  {
    // Per-person opt-in to mark a channel's unread threads read at the end of each day in their
    // timezone. auto_read_day is the last local day swept, so a restart or a second tick does nothing.
    version: 86,
    name: 'channel_auto_read',
    up(db) {
      const has = (name: string) => all<{ name: string }>(db, 'PRAGMA table_info(channel_members)').some((c) => c.name === name);
      if (!has('auto_read_daily')) db.exec('ALTER TABLE channel_members ADD COLUMN auto_read_daily INTEGER NOT NULL DEFAULT 0');
      if (!has('auto_read_day')) db.exec('ALTER TABLE channel_members ADD COLUMN auto_read_day TEXT');
    },
  },
  {
    // Quote replies sent from Twist copied the "<name> via Hidoki:" label of the post they quoted
    // into the quote. The label comes off the stored quote lines; sync baselines follow the new text
    // so the cleanup isn't pushed back to Twist as a local edit.
    version: 89,
    name: 'twist_quote_labels',
    up(db) {
      // Only posts that came from Twist (pulled, or imported before origins were kept), and only
      // where the baseline matches the stored text: a row with an edit still to push, or with no
      // baseline (which sync settles by comparing with Twist), is left as it is, so nothing here
      // can send a change to Twist. Both writes share the migration's transaction.
      const tables = { comment: 'comments', message: 'conversation_messages' } as const;
      const names = new Map<number, Set<string>>();
      for (const [kind, table] of Object.entries(tables)) {
        const rows = all<Record<string, unknown> & { id: number; content: string; workspace_id: number; baseline: string }>(db,
          `SELECT t.*, m.local_hash AS baseline FROM ${table} t
           JOIN import_id_map m ON m.source = 'twist' AND m.workspace_id = t.workspace_id AND m.kind = ? AND m.local_id = t.id
           WHERE COALESCE(m.origin, 'twist') = 'twist' AND m.local_hash IS NOT NULL
             AND (t.content LIKE '%> %via Hidoki:%' OR t.content LIKE '%> %via Filo:%')`, kind);
        for (const row of rows) {
          if (row.baseline !== localHash(row)) continue;
          let known = names.get(row.workspace_id);
          if (!known) names.set(row.workspace_id, (known = labelNames(db, row.workspace_id)));
          const content = stripQuoteLabels(row.content, known);
          if (content === row.content) continue;
          run(db, `UPDATE ${table} SET content = ? WHERE id = ?`, content, row.id);
          run(db, "UPDATE import_id_map SET local_hash = ? WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?",
            localHash({ ...row, content }), row.workspace_id, kind, row.id);
        }
      }
    },
  },
  {
    // Each workspace's accent colour, a palette key from services/accents.ts. NULL reads as Hidoki
    // blue, so existing workspaces look as they did.
    version: 93,
    name: 'workspace_accent',
    up(db) {
      if (!all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').some((c) => c.name === 'accent')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN accent TEXT');
      }
    },
  },
  {
    // A channel can show a built-in icon or one emoji in place of its #. JSON or NULL. The old
    // integer icon column stays as Twist data and is never drawn.
    version: 95,
    name: 'channel_symbol',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(channels)').some((c) => c.name === 'symbol');
      if (!has) db.exec('ALTER TABLE channels ADD COLUMN symbol TEXT');
    },
  },
  {
    // Admins can upload an image as a channel's logo. The file is linked to the workspace, like the
    // workspace logo. The index serves the avatar check the file route makes on every request.
    version: 98,
    name: 'channel_logo',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(channels)').some((c) => c.name === 'logo_file_id');
      if (!has) db.exec('ALTER TABLE channels ADD COLUMN logo_file_id TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_channels_logo_file ON channels(logo_file_id) WHERE logo_file_id IS NOT NULL');
    },
  },
  {
    // Alerts channels: an admin marks a channel as a feed of automated posts, which stay out of the
    // Inbox unless they mention someone. Each member picks how much of it notifies them
    // (all, mentions or none); NULL means the default, mentions.
    version: 94,
    name: 'alerts_channels',
    up(db) {
      const has = (table: string, name: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === name);
      if (!has('channels', 'alerts')) db.exec('ALTER TABLE channels ADD COLUMN alerts INTEGER NOT NULL DEFAULT 0');
      if (!has('channel_members', 'notify')) {
        db.exec("ALTER TABLE channel_members ADD COLUMN notify TEXT CHECK (notify IN ('all', 'mentions', 'none'))");
      }
    },
  },
  {
    // Link previews: a cache of fetched page details keyed by normalised URL, the preview each post
    // shows (JSON, or {"url","hidden":true} once removed), and a workspace switch. The post columns
    // stay out of the object-version triggers (v53, v57): a preview isn't an edit, so it never changes
    // an ETag or an If-Match check.
    version: 97,
    name: 'link_previews',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS link_previews (
        url TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('ok', 'none', 'error')),
        title TEXT, description TEXT, site_name TEXT, image_url TEXT,
        fetched_at INTEGER NOT NULL
      )`);
      for (const table of ['threads', 'comments', 'conversation_messages']) {
        const has = all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === 'link_preview');
        if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN link_preview TEXT`);
      }
      const ws = all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').some((c) => c.name === 'link_previews');
      if (!ws) db.exec('ALTER TABLE workspaces ADD COLUMN link_previews INTEGER NOT NULL DEFAULT 1');
    },
  },
  {
    // When someone finished or skipped the first-run tour. People who have already used Hidoki count
    // as done, so only new members and imported people who haven't claimed their account see it.
    version: 103,
    name: 'users_tour_completed_at',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(users)').some((c) => c.name === 'tour_completed_at');
      if (!has) db.exec('ALTER TABLE users ADD COLUMN tour_completed_at INTEGER');
      db.exec('UPDATE users SET tour_completed_at = created_at WHERE tour_completed_at IS NULL AND pending = 0 AND claim_legacy = 0');
    },
  },
  {
    // When a recurring run that failed is tried again. next_at keeps the time the run was due.
    version: 106,
    name: 'recurring_threads_retry_at',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(recurring_threads)').some((c) => c.name === 'retry_at');
      if (!has) db.exec('ALTER TABLE recurring_threads ADD COLUMN retry_at INTEGER');
    },
  },
  {
    // Remind me and Saved as a Later list. saved_items holds saved comments and messages, and the
    // Later details (state, due date, reminder) of any saved item. A thread is saved while
    // thread_user_state.starred = 1; its row here only adds details, so Twist sync, which writes
    // only starred, is unchanged. thread_user_state.reminder_at is set when a reminder for the
    // thread or one of its comments fires, and cleared when the thread is marked done.
    version: 99,
    name: 'saved_items',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS saved_items (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message')),
        target_id INTEGER NOT NULL,
        thread_id INTEGER,
        conversation_id INTEGER,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'completed')),
        due_at INTEGER,
        remind_at INTEGER,
        reminded_at INTEGER,
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        PRIMARY KEY (user_id, target_type, target_id)
      );
      CREATE INDEX IF NOT EXISTS saved_items_list ON saved_items(user_id, workspace_id, state, due_at);
      CREATE INDEX IF NOT EXISTS saved_items_remind ON saved_items(remind_at) WHERE remind_at IS NOT NULL AND reminded_at IS NULL;`);
      const has = all<{ name: string }>(db, 'PRAGMA table_info(thread_user_state)').some((c) => c.name === 'reminder_at');
      if (!has) db.exec('ALTER TABLE thread_user_state ADD COLUMN reminder_at INTEGER');
    },
  },
  {
    // The key an agent scheduled a post or set up a recurring thread with, so revoking it holds them.
    version: 104,
    name: 'queued_post_credentials',
    up(db) {
      for (const table of ['scheduled_posts', 'recurring_threads']) {
        const has = all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === 'credential_id');
        if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN credential_id INTEGER`);
      }
    },
  },
  {
    // Whether AI wrote a recurring thread, and through which app, as scheduled posts record it, so
    // each run carries the label. An agent's are known already.
    version: 105,
    name: 'recurring_thread_stamp',
    up(db) {
      const cols = all<{ name: string }>(db, 'PRAGMA table_info(recurring_threads)').map((c) => c.name);
      if (!cols.includes('ai')) db.exec('ALTER TABLE recurring_threads ADD COLUMN ai INTEGER NOT NULL DEFAULT 0');
      if (!cols.includes('via_client_id')) db.exec('ALTER TABLE recurring_threads ADD COLUMN via_client_id INTEGER');
      db.exec("UPDATE recurring_threads SET ai = 1 WHERE author_id IN (SELECT id FROM users WHERE kind = 'agent')");
    },
  },
  {
    // Whether Twist listed an imported person as a current member, so an account nobody has claimed
    // yet goes only to someone still in the team. NULL is unknown and isn't claimable. Until now an
    // import kept only the removed flag, which says who left but not that the rest are still there:
    // they stay unknown until the next import or sync asks Twist. removed_here marks a removal made in
    // Hidoki, which no import or sync undoes. Who made the earlier ones wasn't kept, so those stand too.
    version: 110,
    name: 'imported_member_status',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('workspace_users', 'twist_status')) {
        db.exec("ALTER TABLE workspace_users ADD COLUMN twist_status TEXT CHECK (twist_status IN ('current', 'removed'))");
        db.exec("UPDATE workspace_users SET twist_status = 'removed' WHERE removed = 1 AND user_id IN (SELECT id FROM users WHERE pending = 1)");
      }
      if (!has('workspace_users', 'removed_here')) {
        db.exec('ALTER TABLE workspace_users ADD COLUMN removed_here INTEGER NOT NULL DEFAULT 0');
        db.exec('UPDATE workspace_users SET removed_here = 1 WHERE removed = 1');
      }
      if (!has('twist_sync', 'members_checked_at')) db.exec('ALTER TABLE twist_sync ADD COLUMN members_checked_at INTEGER');
    },
  },
  {
    // What was decided about a member in Hidoki. role_here: an admin set their role, which an imported
    // person who hasn't joined otherwise takes from Twist on each import. returned_here: an invite
    // brought them back after a removal, which no import undoes. decided_seq is when they were last
    // removed or given another role and sent_seq when an invite was last sent, both counted by the
    // workspace's member_seq: an invite that isn't later than the decision is beaten by it.
    // Removals from before this come first in that order, ahead of any invite sent from now on, and the
    // invites open to those people's addresses go. Imported people who never joined keep theirs.
    // Only invites and removals not yet counted are touched, so a rerun changes nothing.
    // link_hash ties an invite asked for through the team link to that link. The requests already open
    // don't say which link they came from, perhaps one since reset, so theirs stays NULL and they no
    // longer work: the person asks again, or an admin resends it from the list.
    version: 112,
    name: 'member_decisions',
    up(db) {
      const has = (table: string, column: string) => all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!has('workspace_users', 'role_here')) db.exec('ALTER TABLE workspace_users ADD COLUMN role_here INTEGER NOT NULL DEFAULT 0');
      if (!has('workspace_users', 'returned_here')) db.exec('ALTER TABLE workspace_users ADD COLUMN returned_here INTEGER NOT NULL DEFAULT 0');
      if (!has('workspace_users', 'decided_seq')) db.exec('ALTER TABLE workspace_users ADD COLUMN decided_seq INTEGER');
      if (!has('invites', 'sent_seq')) db.exec('ALTER TABLE invites ADD COLUMN sent_seq INTEGER NOT NULL DEFAULT 0');
      if (!has('invites', 'link_hash')) db.exec('ALTER TABLE invites ADD COLUMN link_hash TEXT');
      if (!has('workspaces', 'member_seq')) db.exec('ALTER TABLE workspaces ADD COLUMN member_seq INTEGER NOT NULL DEFAULT 1');
      const goneJoined = 'SELECT wu.user_id FROM workspace_users wu JOIN users u ON u.id = wu.user_id WHERE wu.removed = 1 AND u.pending = 0';
      db.exec(`DELETE FROM invites WHERE sent_seq = 0 AND accepted_at IS NULL AND invited_by IS NOT NULL AND EXISTS (
        SELECT 1 FROM (${goneJoined} AND wu.workspace_id = invites.workspace_id) g
        WHERE invites.email IN (SELECT email FROM users WHERE id = g.user_id UNION ALL SELECT email FROM user_emails WHERE user_id = g.user_id))`);
      db.exec('UPDATE workspace_users SET decided_seq = 1 WHERE decided_seq IS NULL AND removed = 1 AND user_id IN (SELECT id FROM users WHERE pending = 0)');
    },
  },
  {
    // Each workspace's AI switch, off for every workspace until one of its admins turns it on.
    version: 108,
    name: 'workspace_ai_enabled',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(workspaces)').some((c) => c.name === 'ai_enabled');
      if (!has) db.exec('ALTER TABLE workspaces ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    // Deleted posts are erased after a while (services/erase-deleted.ts). deleted_at is the date on
    // record and nothing more: the wait is counted from erase_from, which the job sets when it first
    // sees the row, so a wrong clock can't make anything due early and an upgrade erases nothing at
    // once. The triggers cover every way a post is written (routes, Twist sync, imports): an erased
    // row stays blank and deleted whatever is written to it. files.unlinked_at is when a post last let
    // go of a file, others may still have it; its wait starts again each time.
    version: 109,
    name: 'erase_deleted',
    up(db) {
      const addColumn = (table: string, column: string) => {
        const has = all<{ name: string }>(db, `PRAGMA table_info(${table})`).some((c) => c.name === column);
        if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`);
      };
      db.exec('CREATE TABLE IF NOT EXISTS erase_watch (kind TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (kind, id)) WITHOUT ROWID');
      const erased = (type: string, id: string) =>
        `(${type} = 'thread' AND EXISTS (SELECT 1 FROM threads WHERE id = ${id} AND erased_at IS NOT NULL))
          OR (${type} = 'comment' AND EXISTS (SELECT 1 FROM comments WHERE id = ${id} AND erased_at IS NOT NULL))
          OR (${type} = 'message' AND EXISTS (SELECT 1 FROM conversation_messages WHERE id = ${id} AND erased_at IS NOT NULL))`;
      for (const table of Object.keys(ERASED_COLUMNS)) {
        addColumn(table, 'deleted_at');
        addColumn(table, 'erased_at');
        addColumn(table, 'erase_from');
        run(db, `UPDATE ${table} SET deleted_at = ? WHERE deleted = 1 AND deleted_at IS NULL`, now());
        db.exec(`
          CREATE INDEX IF NOT EXISTS ${table}_to_erase ON ${table}(erase_from) WHERE deleted = 1 AND erased_at IS NULL;
          CREATE INDEX IF NOT EXISTS ${table}_citing ON ${table}(id) WHERE instr(parts, '"citation"');
          DROP TRIGGER IF EXISTS ${table}_deleted_at;
          CREATE TRIGGER ${table}_deleted_at AFTER UPDATE OF deleted ON ${table} WHEN NEW.deleted != OLD.deleted AND NEW.erased_at IS NULL BEGIN
            UPDATE ${table} SET deleted_at = CASE WHEN NEW.deleted = 1 THEN coalesce(NEW.deleted_at, unixepoch()) END, erase_from = NULL WHERE id = NEW.id;
          END;
          DROP TRIGGER IF EXISTS ${table}_inserted_deleted;
          CREATE TRIGGER ${table}_inserted_deleted AFTER INSERT ON ${table} WHEN NEW.deleted = 1 AND NEW.deleted_at IS NULL BEGIN
            UPDATE ${table} SET deleted_at = unixepoch() WHERE id = NEW.id;
          END;
          -- While a file check runs, erase_watch has a row (kind 'check') and collects the posts written meanwhile.
          DROP TRIGGER IF EXISTS ${table}_watch_insert;
          CREATE TRIGGER ${table}_watch_insert AFTER INSERT ON ${table} WHEN EXISTS (SELECT 1 FROM erase_watch) BEGIN
            INSERT OR IGNORE INTO erase_watch (kind, id) VALUES ('${table}', NEW.id);
          END;
          DROP TRIGGER IF EXISTS ${table}_watch_update;
          CREATE TRIGGER ${table}_watch_update AFTER UPDATE OF content, attachments, parts, mask ON ${table} WHEN EXISTS (SELECT 1 FROM erase_watch) BEGIN
            INSERT OR IGNORE INTO erase_watch (kind, id) VALUES ('${table}', NEW.id);
          END;
          -- Attachments have file_refs. A file shown only by a link in the text or by a card has none,
          -- so an edit that takes it out starts its wait here.
          DROP TRIGGER IF EXISTS ${table}_let_go;
          CREATE TRIGGER ${table}_let_go AFTER UPDATE OF content, parts ON ${table}
          WHEN NEW.erased_at IS NULL AND ((instr(OLD.content, '/files/') AND NEW.content != OLD.content)
            OR (instr(OLD.parts, 'imageFileId') AND NEW.parts IS NOT OLD.parts)) BEGIN
            UPDATE files SET unlinked_at = unixepoch(), erase_from = NULL WHERE workspace_id = NEW.workspace_id
              AND instr(OLD.content || coalesce(OLD.parts, ''), id) AND NOT instr(NEW.content || coalesce(NEW.parts, ''), id);
          END;`);
      }
      keepErased(db);
      addColumn('files', 'unlinked_at');
      addColumn('files', 'erase_from');
      db.exec(`
        CREATE INDEX IF NOT EXISTS files_unlinked ON files(erase_from) WHERE unlinked_at IS NOT NULL;
        DROP TRIGGER IF EXISTS file_refs_unlinked;
        CREATE TRIGGER file_refs_unlinked AFTER DELETE ON file_refs BEGIN
          UPDATE files SET unlinked_at = unixepoch(), erase_from = NULL WHERE id = OLD.file_id;
        END;
        DROP TRIGGER IF EXISTS file_refs_linked;
        CREATE TRIGGER file_refs_linked AFTER INSERT ON file_refs WHEN NOT (${erased('NEW.target_type', 'NEW.target_id')}) BEGIN
          UPDATE files SET unlinked_at = NULL, erase_from = NULL WHERE id = NEW.file_id AND unlinked_at IS NOT NULL;
        END;
        -- A file an import stored again only for an erased post has nowhere to show. 0 asks the job for
        -- a day's wait instead of the full one: the import may be about to link it to a live post.
        DROP TRIGGER IF EXISTS file_refs_to_erased;
        CREATE TRIGGER file_refs_to_erased BEFORE INSERT ON file_refs WHEN ${erased('NEW.target_type', 'NEW.target_id')} BEGIN
          UPDATE files SET unlinked_at = unixepoch(), erase_from = 0 WHERE id = NEW.file_id AND unlinked_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM file_refs WHERE file_id = NEW.file_id);
          SELECT RAISE(IGNORE);
        END;
        -- Deleted words leave the index's own pages too, not only its results.
        INSERT INTO search(search, rank) VALUES ('secure-delete', 1);
        INSERT INTO search(search) VALUES ('optimize');`);
    },
  },
  {
    // Twist history that came over short: what's known of each conversation and thread that has a hole
    // (sync/twist/history-store.ts), when stored history was last checked for holes, and how far a
    // thread list too long for one cycle was read. The first cycle after this runs the check.
    version: 111,
    name: 'twist_history',
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS twist_history (
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        kind TEXT NOT NULL CHECK (kind IN ('message', 'comment')),
        local_id INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'waiting', 'done')),
        absent TEXT NOT NULL DEFAULT '[]',
        unsettled TEXT NOT NULL DEFAULT '[]',
        tries INTEGER NOT NULL DEFAULT 0,
        withheld INTEGER NOT NULL DEFAULT 0,
        missing INTEGER NOT NULL DEFAULT 0,
        renumbered INTEGER NOT NULL DEFAULT 0,
        stale_from INTEGER,
        stale_to INTEGER,
        added INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, kind, local_id)
      ) WITHOUT ROWID`);
      const cols = all<{ name: string }>(db, 'PRAGMA table_info(twist_sync)').map((c) => c.name);
      if (!cols.includes('history_checked_at')) db.exec('ALTER TABLE twist_sync ADD COLUMN history_checked_at INTEGER');
      if (!cols.includes('threads_backlog')) db.exec('ALTER TABLE twist_sync ADD COLUMN threads_backlog TEXT');
    },
  },
  {
    // A file only a template or recurring thread shows starts its wait when it's taken out or its owner is
    // deleted, as with a post (migration 109). Without that it went with the last post that had it, at once.
    version: 113,
    name: 'template_files_let_go',
    up(db) {
      for (const table of ['thread_templates', 'recurring_threads']) {
        const letGo = "UPDATE files SET unlinked_at = unixepoch(), erase_from = NULL WHERE workspace_id = OLD.workspace_id AND instr(OLD.content, id)";
        db.exec(`
          DROP TRIGGER IF EXISTS ${table}_let_go;
          CREATE TRIGGER ${table}_let_go AFTER UPDATE OF content ON ${table} WHEN instr(OLD.content, '/files/') AND NEW.content != OLD.content BEGIN
            ${letGo} AND NOT instr(NEW.content, id);
          END;
          DROP TRIGGER IF EXISTS ${table}_deleted_let_go;
          CREATE TRIGGER ${table}_deleted_let_go AFTER DELETE ON ${table} WHEN instr(OLD.content, '/files/') BEGIN
            ${letGo};
          END;`);
      }
    },
  },
  {
    // Set on someone an invite brought back whose place in a private channel rests on Twist's list: they
    // were in it while it was public, and stayed when it turned private because Twist listed them, or
    // their own import put them in it.
    version: 114,
    name: 'channel_member_twist_listed',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(channel_members)').some((c) => c.name === 'twist_listed');
      if (!has) db.exec('ALTER TABLE channel_members ADD COLUMN twist_listed INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    // Erasing a post takes the name and picture an integration posted it under too. For a database where
    // migration 109 ran before that: its triggers again, and the posts already erased.
    version: 116,
    name: 'erase_masks',
    up(db) {
      keepErased(db);
      for (const table of Object.keys(ERASED_COLUMNS)) db.exec(`UPDATE ${table} SET mask = NULL WHERE erased_at IS NOT NULL AND mask IS NOT NULL`);
    },
  },
  {
    // A subscription made with the Twist-compatible hooks/subscribe is an endpoint of kind 'twist': its
    // owner's view, like 'owned', narrowed to the channel, thread or conversation in filter.
    version: 117,
    name: 'twist_hooks',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(webhook_endpoints)').some((c) => c.name === 'filter');
      if (!has) db.exec('ALTER TABLE webhook_endpoints ADD COLUMN filter TEXT');
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS webhook_endpoints_twist
        ON webhook_endpoints(workspace_id, owner_user_id, url, types, filter) WHERE kind = 'twist'`);
      db.exec('DROP TRIGGER IF EXISTS webhook_deliveries_enqueue');
      db.exec(`CREATE TRIGGER webhook_deliveries_enqueue AFTER INSERT ON events WHEN NEW.workspace_id IS NOT NULL BEGIN
        INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, next_attempt_at, created_at, updated_at)
        SELECT e.id, NEW.id, NEW.type, NEW.created_at, NEW.created_at, NEW.created_at
        FROM webhook_endpoints e
        JOIN workspace_users wu ON wu.workspace_id = e.workspace_id AND wu.user_id = e.owner_user_id AND wu.removed = 0
        JOIN users u ON u.id = e.owner_user_id AND u.removed = 0
        WHERE e.workspace_id = NEW.workspace_id AND e.status = 'enabled' AND e.scopes != ''
          AND EXISTS (SELECT 1 FROM json_each(e.types) t WHERE t.value = NEW.type
            OR (substr(t.value, -2) = '.*' AND substr(NEW.type, 1, length(t.value) - 1) = substr(t.value, 1, length(t.value) - 1)))
          AND (e.filter IS NULL OR (
            (json_extract(e.filter, '$.channelId') IS NULL OR json_extract(e.filter, '$.channelId') = NEW.channel_id)
            AND (json_extract(e.filter, '$.threadId') IS NULL OR json_extract(e.filter, '$.threadId') = NEW.thread_id)
            AND (json_extract(e.filter, '$.conversationId') IS NULL OR json_extract(e.filter, '$.conversationId') = NEW.conversation_id)))
          AND (
            (e.kind IN ('owned', 'twist')
              AND (e.channel_ids IS NULL OR EXISTS (SELECT 1 FROM json_each(e.channel_ids) ch WHERE ch.value = NEW.channel_id))
              AND (
                EXISTS (SELECT 1 FROM json_each(NEW.audience, '$.users') x WHERE x.value = e.owner_user_id)
                OR EXISTS (SELECT 1 FROM channels c WHERE c.id = json_extract(NEW.audience, '$.channel')
                  AND ((c.public = 1 AND wu.role != 'GUEST')
                    OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = e.owner_user_id)))
                OR EXISTS (SELECT 1 FROM conversation_users cu WHERE cu.conversation_id = json_extract(NEW.audience, '$.conversation')
                  AND cu.user_id = e.owner_user_id)
                OR json_extract(NEW.audience, '$.workspace') = NEW.workspace_id
              ))
            OR (e.kind = 'workspace' AND wu.role = 'ADMIN' AND CASE
              WHEN NEW.channel_id IS NOT NULL THEN EXISTS (SELECT 1 FROM json_each(e.channel_ids) g WHERE g.value = NEW.channel_id)
              WHEN NEW.conversation_id IS NOT NULL THEN EXISTS (SELECT 1 FROM json_each(e.conversation_ids) g WHERE g.value = NEW.conversation_id)
              ELSE json_extract(NEW.audience, '$.workspace') = NEW.workspace_id END)
            OR (e.kind = 'legacy' AND wu.role = 'ADMIN' AND (
              EXISTS (SELECT 1 FROM channels c WHERE c.id = json_extract(NEW.audience, '$.channel')
                AND (c.public = 1 OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = e.owner_user_id)))
              OR EXISTS (SELECT 1 FROM conversation_users cu WHERE cu.conversation_id = json_extract(NEW.audience, '$.conversation')
                AND cu.user_id = e.owner_user_id)))
          )
        ON CONFLICT (endpoint_id, event_id) DO NOTHING;
      END`);
    },
  },
  {
    // Tells an installed app that isn't an AI agent, like a website, from an agent, for its badge and for runs.
    // An app is an agent when it connects to /mcp or asks for runs:write, or when someone made it a key
    // that does. The posts already made through plain apps lose their AI mark by the same rule, and the
    // runs waiting for one end, since it has no way to take them.
    version: 119,
    name: 'plain_apps',
    up(db) {
      const has = all<{ name: string }>(db, 'PRAGMA table_info(users)').some((c) => c.name === 'app');
      if (!has) db.exec('ALTER TABLE users ADD COLUMN app INTEGER NOT NULL DEFAULT 0');
      const isAgents = (t: string) => `(' ' || ${t}.resource || ' ' LIKE '% mcp %' OR ' ' || ${t}.scopes || ' ' LIKE '% runs:write %')`;
      db.exec(`UPDATE users SET app = 1 WHERE kind = 'agent'
        AND EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id = (SELECT max(id) FROM oauth_grants WHERE actor = users.id) AND NOT ${isAgents('g')})
        AND NOT EXISTS (SELECT 1 FROM credentials c WHERE c.user_id = users.id AND c.kind = 'agk' AND c.revoked_at IS NULL AND ${isAgents('c')})`);
      db.exec(`UPDATE runs SET status = 'cancelled', lease_until = NULL, cancel_requested_at = coalesce(cancel_requested_at, unixepoch()), finished_at = unixepoch(), updated_at = unixepoch()
        WHERE status IN ('pending', 'working', 'awaiting_input') AND agent_id IN (SELECT id FROM users WHERE app = 1)`);
      for (const [table, author] of [['threads', 'creator'], ['comments', 'creator'], ['conversation_messages', 'creator'], ['scheduled_posts', 'user_id'], ['recurring_threads', 'author_id']]) {
        const grants = `SELECT 1 FROM oauth_grants g WHERE g.client_id = ${table}.via_client_id AND g.actor = ${table}.${author}`;
        db.exec(`UPDATE ${table} SET ai = 0 WHERE ai = 1 AND (${author} IN (SELECT id FROM users WHERE app = 1)
          OR (EXISTS (${grants}) AND NOT EXISTS (${grants} AND ${isAgents('g')})))`);
      }
    },
  },
  {
    // The highest id among each table's deleted rows, so that nextId never gives one out again: approvals,
    // runs, saved items and others name rows without a foreign key, and would take the new row for the old.
    // Triggers keep it, so it counts every delete, cascades and an older server's included. It starts at
    // the highest id something still names whose row is gone, going only by what the server writes after
    // finding the row: a number that anyone could send would use up the ids. One over 2^40 (db.ts takes no
    // id from elsewhere above that either) doesn't count here. A delete always does. A later migration that
    // rebuilds one of these tables has to make its trigger again.
    version: 132,
    name: 'id_marks',
    up(db) {
      const columns: Record<string, string> = {
        workspace_id: 'workspaces', channel_id: 'channels', default_channel_id: 'channels', thread_id: 'threads', last_thread_id: 'threads', comment_id: 'comments',
        conversation_id: 'conversations', user_id: 'users', actor_user_id: 'users', creator: 'users', created_by: 'users', requested_by: 'users',
      };
      const lists: Record<string, string> = { channel_ids: 'channels', conversation_ids: 'conversations', groups: 'groups', default_groups: 'groups' };
      const pairs = [['target_type', 'target_id'], ['object_type', 'object_id'], ['source_type', 'source_id'], ['kind', 'local_id'], ['kind', 'target_id']] as const;
      const types: Record<string, string> = {
        workspace: 'workspaces', channel: 'channels', thread: 'threads', comment: 'comments', conversation: 'conversations', message: 'conversation_messages',
        group: 'groups', user: 'users', agent: 'users', member: 'users', invite: 'invites', push_subscription: 'push_subscriptions', import_job: 'import_jobs',
      };
      // A call held for approval: what it's aimed at and, for a move, where to and which threads. The rest of
      // its body isn't checked until it runs, and a custom request holds whatever was sent.
      const target: Record<string, string> = { workspaceId: 'workspaces', channelId: 'channels', conversationId: 'conversations' };
      const filter: Record<string, string> = { channelId: 'channels', threadId: 'threads', conversationId: 'conversations' };

      const named = new Map(['users', 'api_tokens', 'workspaces', 'invites', 'groups', 'channels', 'threads', 'comments', 'conversations',
        'conversation_messages', 'mentions', 'incoming_webhooks', 'outgoing_webhooks', 'push_subscriptions', 'import_jobs'].map((table) => [table, [] as string[]]));
      const add = (table: string, sql: string) => named.get(table)!.push(sql);
      const valid = (column: string) => `CASE WHEN json_valid(${column}) THEN ${column} END`;
      const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
      for (const { name } of all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")) {
        const has = new Set(all<{ name: string }>(db, `PRAGMA table_info(${quoted(name)})`).map((c) => c.name));
        for (const [column, table] of Object.entries(columns)) if (has.has(column)) add(table, `SELECT ${column} AS id FROM ${quoted(name)}`);
        for (const [column, table] of Object.entries(lists)) {
          if (has.has(column)) add(table, `SELECT j.value AS id FROM ${quoted(name)} t, json_each(${valid(`t.${column}`)}) j WHERE t.${column} != '[]'`);
        }
        for (const [type, id] of pairs) {
          // Unblocking someone used to log the number it was sent, whether or not anyone had it.
          const but = name === 'audit_log' ? " AND operation_id != 'unblockUser'" : '';
          if (has.has(type) && has.has(id)) for (const [value, table] of Object.entries(types)) add(table, `SELECT ${id} AS id FROM ${quoted(name)} WHERE ${type} = '${value}'${but}`);
        }
      }
      const command = valid('command');
      for (const [type, table] of Object.entries(types)) {
        add(table, `SELECT json_extract(${command}, '$.target.id') AS id FROM approvals WHERE kind = 'gated' AND json_extract(${command}, '$.target.type') = '${type}'`);
      }
      for (const [key, table] of Object.entries(target)) add(table, `SELECT json_extract(${command}, '$.target.${key}') AS id FROM approvals WHERE kind = 'gated'`);
      const moves = "kind = 'gated' AND operation_id IN ('moveThread', 'bulkMoveThreads')";
      add('channels', `SELECT json_extract(${command}, '$.body.channelId') AS id FROM approvals WHERE ${moves}`);
      add('threads', `SELECT j.value AS id FROM approvals, json_each(${command}, '$.body.threadIds') j WHERE ${moves}`);
      for (const [key, table] of Object.entries(filter)) add(table, `SELECT json_extract(${valid('filter')}, '$.${key}') AS id FROM webhook_endpoints`);
      // Who may approve: { users, groups }, or several of those in { all }.
      for (const name of ['approval_policies', 'approvals']) {
        for (const key of ['users', 'groups']) add(key, `SELECT j.value AS id FROM ${name} t, json_tree(${valid('t.approvers')}) j WHERE j.path LIKE '%.${key}'`);
      }

      db.exec('CREATE TABLE IF NOT EXISTS id_marks (table_name TEXT PRIMARY KEY, highest_deleted INTEGER NOT NULL) WITHOUT ROWID');
      for (const [table, refs] of named) {
        // One at a time: SQLite limits how many selects a union takes.
        const gone = refs.map((sql) => one<{ id: number | null }>(db,
          `SELECT max(id) AS id FROM (${sql}) WHERE typeof(id) = 'integer' AND id BETWEEN 1 AND ${2 ** 40} AND id NOT IN (SELECT id FROM ${table})`)!.id ?? 0);
        run(db, `INSERT INTO id_marks (table_name, highest_deleted) VALUES (?, ?)
          ON CONFLICT(table_name) DO UPDATE SET highest_deleted = max(highest_deleted, excluded.highest_deleted)`, table, Math.max(0, ...gone));
        db.exec(`CREATE TRIGGER IF NOT EXISTS id_mark_${table} AFTER DELETE ON ${table}
          WHEN OLD.id > (SELECT highest_deleted FROM id_marks WHERE table_name = '${table}') BEGIN
            UPDATE id_marks SET highest_deleted = OLD.id WHERE table_name = '${table}';
          END`);
      }
    },
  },
];
