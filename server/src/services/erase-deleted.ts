import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import type { Config } from '../config.ts';
import { all, getSetting, jsonParse, one, run, setSetting, tx, type DB } from '../db/db.ts';
import type { FileRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { IDEMPOTENCY_WINDOW_SEC } from '../api/idempotency.ts';
import { pictureSettled, queuedPictures } from '../importers/twist/mask-pictures.ts';
import { dropAvatarVariant } from './avatar-variant.ts';
import { ERASED_COLUMNS } from './erased-columns.ts';
import { filePath } from './files.ts';
import { ACTIVE } from './jobs.ts';
import { partsFallback, type Part } from './parts.ts';
import { registerSweep } from './scheduler.ts';
import { indexComment, indexMessage, indexThread, unindex } from './search-index.ts';

// Deleting a post hides it at once; this sweep erases it for good once it has been deleted for
// HIDOKI_ERASE_DELETED_AFTER_DAYS: its text, every copy of that text the server holds, and its
// files. The empty row stays, and the triggers of migration 109 keep it empty whatever a sync or an
// import writes to it. Each chunk is a transaction of its own that asks the database what is still
// due, so requests run in between and a restart carries on where it stopped.
//
// Erasing can't be undone, so no recorded date is trusted: a row's wait starts when this job first sees
// it (erase_from), and is counted on the job's own clock, which only moves by time that passed between
// two runs. A clock that jumps, forward or back, or a deletion dated 1970 makes nothing due early.

const DAY = 86400;
export const PREVIEW_CACHE_SEC = 30 * DAY;
export const ERASE_LIMITS = { posts: 200, chunk: 5, files: 20, rows: 500 };

type Kind = 'thread' | 'comment' | 'message';
type Due = { kind: Kind; id: number; thread_id: number | null; workspace_id: number; deleted_at: number | null; erase_from: number; text: string };
export type Erased = { threads: number; comments: number; messages: number; files: number; filesKept: number; filesFailed: number };

const TABLES = { thread: 'threads', comment: 'comments', message: 'conversation_messages' } as const;
const COUNTED = { thread: 'threads', comment: 'comments', message: 'messages' } as const;
const INDEX = { threads: indexThread, comments: indexComment, conversation_messages: indexMessage };
const blank = (kind: Kind) => Object.entries(ERASED_COLUMNS[TABLES[kind]]).map(([column, value]) => `${column} = ${value}`).join(', ');
const text = (alias: string) => `${alias}.content || ' ' || ${alias}.attachments || ' ' || coalesce(${alias}.parts, '')`;

// A deleted thread takes all of its comments with it, and goes last so that a restart finds the rest.
const DUE: [Kind, string][] = [
  ['message', `SELECT m.id, NULL AS thread_id, m.workspace_id, m.deleted_at, m.erase_from, ${text('m')} AS text FROM conversation_messages m
    WHERE m.erase_from <= ? AND m.deleted = 1 AND m.erased_at IS NULL ORDER BY m.erase_from LIMIT ?`],
  ['comment', `SELECT c.id, c.thread_id, c.workspace_id, c.deleted_at, c.erase_from, ${text('c')} AS text FROM comments c
    WHERE c.erase_from <= ? AND c.deleted = 1 AND c.erased_at IS NULL ORDER BY c.erase_from LIMIT ?`],
  ['comment', `SELECT c.id, c.thread_id, c.workspace_id, t.deleted_at, t.erase_from, ${text('c')} AS text FROM threads t CROSS JOIN comments c ON c.thread_id = t.id
    WHERE t.erase_from <= ? AND t.deleted = 1 AND t.erased_at IS NULL AND c.erased_at IS NULL LIMIT ?`],
  ['thread', `SELECT t.id, t.id AS thread_id, t.workspace_id, t.deleted_at, t.erase_from, ${text('t')} AS text FROM threads t
    WHERE t.erase_from <= ? AND t.deleted = 1 AND t.erased_at IS NULL AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.thread_id = t.id AND c.erased_at IS NULL)
    ORDER BY t.erase_from LIMIT ?`],
];

// The job's clock: seconds that really passed, starting from the date of its first run. Only the machine's
// uptime can tell, and only between two runs in the same start of the machine, however long the server was
// off in between and whatever the date did. Across a restart, or on another host the database was moved to,
// nothing counts: the date may have been wrong before or be wrong now, and the other host's uptime says
// nothing about this one. Counting goes on from the next run, so what's deleted still goes after enough time up.
const CLOCK = 'erase_clock';
const CLOCK_SAVED_EVERY = 60;
type Clock = { at: number; clock: number; boot?: string; up?: number };

// Which start of the machine this is. Where the system doesn't say, only this process is sure to be in the same one.
const BOOT = (() => {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || randomUUID();
  } catch {
    return randomUUID();
  }
})();

export function eraseClock(db: DB, at: number, up?: number): { last: Clock | null; next: Clock; jumped: boolean } {
  const last = jsonParse<Clock | null>(getSetting(db, CLOCK), null);
  const seen: Pick<Clock, 'boot' | 'up'> = up === undefined ? {} : { boot: BOOT, up: Math.floor(up) };
  if (!last) return { last, next: { at, clock: at, ...seen }, jumped: false };
  const passed = at - last.at;
  const counted = seen.up !== undefined && last.up !== undefined && last.boot === BOOT ? Math.max(seen.up - last.up, 0) : 0;
  return { last, next: { at, clock: last.clock + counted, ...seen }, jumped: Math.abs(passed - counted) > DAY };
}

// Starts the wait of what was deleted, or let go by its post, since the last run.
async function startWaits(db: DB, clock: number, period: number, batch: number): Promise<void> {
  const each = async (sql: string, ...params: number[]) => {
    while (db.isOpen && Number(run(db, sql, ...params, batch).changes) === batch) await pause();
  };
  for (const table of Object.values(TABLES)) {
    await each(`UPDATE ${table} SET erase_from = ? WHERE id IN (SELECT id FROM ${table} WHERE deleted = 1 AND erased_at IS NULL AND erase_from IS NULL LIMIT ?)`, clock);
  }
  // 0 is a copy stored again for an erased post only (migration 109): a day is enough.
  for (const [from, start] of [['IS NULL', clock], ['= 0', clock - period + DAY]] as const) {
    await each(`UPDATE files SET erase_from = ? WHERE id IN (SELECT id FROM files WHERE unlinked_at IS NOT NULL AND erase_from ${from} LIMIT ?)`, start);
  }
  // A post has had these for a whole period since another let go of them, so that no longer matters.
  await each(`UPDATE files SET unlinked_at = NULL, erase_from = NULL WHERE id IN (SELECT id FROM files f WHERE unlinked_at IS NOT NULL AND erase_from <= ?
    AND EXISTS (SELECT 1 FROM file_refs r WHERE r.file_id = f.id) LIMIT ?)`, clock - period);
}

function erasePost(db: DB, p: Due, at: number, period: number): void {
  const { kind, id } = p;
  unindex(db, kind, id);
  for (const table of ['polls', 'follow_ups', 'interactions', 'notification_digest', 'reactions', 'mentions']) {
    run(db, `DELETE FROM ${table} WHERE target_type = ? AND target_id = ?`, kind, id);
  }
  // Twist sync keeps what it sent and what it found in Twist while it matches the two.
  run(db, "UPDATE twist_sends SET title = NULL, content = '', remote = NULL, candidate_info = '{}' WHERE kind = ? AND local_id = ?", kind, id);
  run(db, 'DELETE FROM twist_file_jobs WHERE workspace_id = ? AND kind = ? AND local_id = ?', p.workspace_id, kind, id);
  // The butler's one-line reasons were written from the text that was there at the time.
  if (p.thread_id !== null) run(db, 'DELETE FROM inbox_triage WHERE thread_id = ? AND created_at <= ?', p.thread_id, Math.max(p.deleted_at ?? 0, at - period));
  // So was what an agent it started said about its work.
  run(db, "UPDATE runs SET status_text = '', plan = NULL WHERE source_type = ? AND source_id = ?", kind, id);
  // An issue made from a comment took its title from it. The thread keeps the link.
  if (kind === 'comment' && run(db, "UPDATE github_issue_links SET title = '' WHERE thread_id = ? AND comment_id = ?", p.thread_id, id).changes) {
    run(db, `UPDATE comments SET system_message = json_remove(system_message, '$.title') WHERE thread_id = ? AND json_valid(system_message)
      AND json_extract(system_message, '$.type') = 'GITHUB_ISSUE' AND json_extract(system_message, '$.commentId') = ?`, p.thread_id, id);
  }
  if (kind === 'thread') {
    for (const table of ['polls', 'follow_ups', 'notification_digest', 'github_issue_links', 'github_items', 'thread_notion_pages']) run(db, `DELETE FROM ${table} WHERE thread_id = ?`, id);
    run(db, "DELETE FROM email_in_addresses WHERE kind = 'thread' AND target_id = ?", id);
  }
  // The files it carried or named have waited as long as the post did, unless another post let go of
  // one later: that one's own wait stands.
  const files = all<{ id: string; unlinked_at: number | null; erase_from: number | null; linked: number }>(db,
    `SELECT id, unlinked_at, erase_from, EXISTS (SELECT 1 FROM file_refs r WHERE r.file_id = files.id AND NOT (r.target_type = ? AND r.target_id = ?)) AS linked
     FROM files WHERE workspace_id = ? AND id IN (SELECT file_id FROM file_refs WHERE target_type = ? AND target_id = ? UNION SELECT value FROM json_each(?))`,
    kind, id, p.workspace_id, kind, id, JSON.stringify(p.text.match(/[\w-]{20,64}/g) ?? []));
  run(db, 'DELETE FROM file_refs WHERE target_type = ? AND target_id = ?', kind, id);
  for (const f of files) {
    const from = f.unlinked_at === null ? (f.linked ? null : p.erase_from) : f.erase_from && Math.max(f.erase_from, p.erase_from);
    run(db, 'UPDATE files SET unlinked_at = ?, erase_from = ? WHERE id = ?', f.unlinked_at ?? (f.linked ? null : at), from, f.id);
  }
  run(db, `UPDATE ${TABLES[kind]} SET deleted = 1, deleted_at = coalesce(deleted_at, ?), erased_at = ?, ${blank(kind)} WHERE id = ?`, p.deleted_at ?? at, at, id);
}

// Agents cite posts with a quote and a title: a citation of an erased post keeps only what it points
// at, and so does the text the server built from it for apps that don't draw parts.
function blankCitations(db: DB, erased: Due[]): void {
  const gone = new Set(erased.map((p) => `${p.kind}:${p.id}`));
  for (const table of Object.values(TABLES)) {
    for (const row of all<{ id: number; content: string; parts: string; deleted: number }>(db,
      `SELECT id, content, parts, deleted FROM ${table} WHERE instr(parts, '"citation"')`)) {
      let changed = false;
      const parts = jsonParse<Part[]>(row.parts, []);
      const built = partsFallback(parts) === row.content;
      for (const part of parts) {
        if (part.type !== 'citation' || !part.ref || !gone.has(`${part.ref.type}:${part.ref.id}`)) continue;
        part.title = '';
        delete part.quote;
        changed = true;
      }
      if (!changed) continue;
      run(db, `UPDATE ${table} SET parts = ?, content = ? WHERE id = ?`, JSON.stringify(parts), built ? partsFallback(parts) : row.content, row.id);
      if (built && !row.deleted) INDEX[table](db, one<any>(db, `SELECT * FROM ${table} WHERE id = ?`, row.id));
    }
  }
}

// Everything besides file_refs that can show a file, as text to look for its id in.
const SHOWN_BY = [
  'SELECT avatar_file_id FROM users WHERE avatar_file_id IS NOT NULL',
  'SELECT avatar_file_id FROM workspaces WHERE avatar_file_id IS NOT NULL',
  'SELECT logo_file_id FROM channels WHERE logo_file_id IS NOT NULL',
  "SELECT description FROM channels WHERE instr(description, '/files/')",
  "SELECT content || ' ' || attachments || ' ' || coalesce(parts, '') FROM scheduled_posts",
  'SELECT content FROM thread_templates',
  'SELECT content FROM recurring_threads',
  'SELECT avatar_url FROM incoming_webhooks WHERE avatar_url IS NOT NULL',
  "SELECT command FROM approvals WHERE status IN ('pending', 'approved', 'executing')",
];
const POST_FILES = `p.content || ' ' || p.attachments || ' ' || coalesce(p.parts, '') || ' ' || coalesce(p.mask, '')`;
const CAN_SHOW = "p.erased_at IS NULL AND (p.attachments != '[]' OR p.parts IS NOT NULL OR p.mask IS NOT NULL OR instr(p.content, '/files/'))";
const NOT_DELETED = (table: string) => ` AND p.deleted = 0${table === 'comments' ? ' AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = p.thread_id AND t.deleted = 1)' : ''}`;
const STEP_MS = 10;

const note = (value: string | null, ids: Iterable<string>, shown: Set<string>) => {
  if (value) for (const id of ids) if (value.includes(id)) shown.add(id);
};

function shownOutsidePosts(db: DB, ids: string[], shown: Set<string>): void {
  for (const sql of SHOWN_BY) for (const row of db.prepare(sql).iterate() as Iterable<Record<string, string>>) note(Object.values(row)[0]!, ids, shown);
}

// Which of these files a post shows, reading every post in steps of about STEP_MS: the caller lets
// requests run in between. `live` leaves out posts that are deleted and waiting.
function* shownByPosts(db: DB, ids: string[], shown: Set<string>, live = false): Generator<void> {
  for (const table of Object.values(TABLES)) {
    const sql = `SELECT p.id, CASE WHEN ${CAN_SHOW}${live ? NOT_DELETED(table) : ''} THEN ${POST_FILES} END AS text FROM ${table} p WHERE p.id > ? ORDER BY p.id`;
    for (let after = -1, more = true; more;) {
      const until = performance.now() + STEP_MS;
      more = false;
      for (const p of db.prepare(sql).iterate(after) as Iterable<{ id: number; text: string | null }>) {
        note(p.text, ids, shown);
        after = p.id;
        if (performance.now() > until) {
          more = true;
          break;
        }
      }
      yield;
      if (!db.isOpen) return;
    }
  }
}

// All at once, for the report command, which is a process of its own.
function filesShown(db: DB, ids: string[], live = false): Set<string> {
  const shown = new Set<string>();
  if (!ids.length) return shown;
  shownOutsidePosts(db, ids, shown);
  for (const _ of shownByPosts(db, ids, shown, live));
  return shown;
}

// Files whose last post is gone and whose time is up. Reading every post for one that still shows a
// file takes a while, so it runs in steps, and erase_watch collects the posts written meanwhile by any
// process. Checking those, the unlink and the row's delete are one step that nothing can come between;
// if the process dies halfway, the row is still there and the next run finishes.
async function eraseFiles(db: DB, config: Config, clock: number, limit: number): Promise<{ gone: string[]; kept: number; failed: number }> {
  const cutoff = clock - config.eraseDeletedAfter;
  const out = { gone: [] as string[], kept: 0, failed: 0 };
  // An export at work may be about to read a file it has already looked up.
  const busy = () => !!one(db, `SELECT 1 FROM jobs WHERE ${ACTIVE}`);
  const DUE_FILES = `SELECT * FROM files f WHERE unlinked_at IS NOT NULL AND erase_from <= ? AND NOT EXISTS (SELECT 1 FROM file_refs r WHERE r.file_id = f.id)`;
  // Left by a process that died during a check.
  run(db, 'DELETE FROM erase_watch');
  if (busy()) return out;
  const found = all<FileRow>(db, `${DUE_FILES} ORDER BY erase_from LIMIT ?`, cutoff, limit).map((f) => f.id);
  if (!found.length) return out;
  const shown = new Set<string>();
  run(db, "INSERT INTO erase_watch (kind, id) VALUES ('check', 0)");
  try {
    for (const _ of shownByPosts(db, found, shown)) await pause();
    if (!db.isOpen || busy()) return out;
    tx(db, () => {
      const due = all<FileRow>(db, `${DUE_FILES} AND id IN (SELECT value FROM json_each(?))`, cutoff, JSON.stringify(found));
      shownOutsidePosts(db, found, shown);
      // Two rows never share a path, but the bytes of one that did must stay.
      for (const f of due) if (one(db, 'SELECT 1 FROM files WHERE workspace_id IS ? AND path = ? AND id != ?', f.workspace_id, f.path, f.id)) shown.add(f.id);
      for (const table of Object.values(TABLES)) {
        for (const p of all<{ text: string }>(db, `SELECT ${POST_FILES} AS text FROM erase_watch w JOIN ${table} p ON p.id = w.id WHERE w.kind = ? AND ${CAN_SHOW}`, table)) note(p.text, found, shown);
      }
      for (const f of due) {
        if (shown.has(f.id)) {
          // Still in use: look again after another full period.
          run(db, 'UPDATE files SET erase_from = ? WHERE id = ?', clock, f.id);
          out.kept++;
          continue;
        }
        try {
          rmSync(filePath(config, f), { force: true });
        } catch {
          // Try this one again in a day, so it doesn't hold up the others.
          run(db, 'UPDATE files SET erase_from = ? WHERE id = ?', cutoff + DAY, f.id);
          out.failed++;
          continue;
        }
        run(db, 'DELETE FROM files WHERE id = ?', f.id);
        out.gone.push(f.id);
      }
    });
    return out;
  } finally {
    if (db.isOpen) run(db, 'DELETE FROM erase_watch');
  }
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function eraseDeleted(deps: Pick<Deps, 'db' | 'config'>, at: number, limits = ERASE_LIMITS, up?: number): Promise<Erased> {
  const { db, config } = deps;
  const done: Erased = { threads: 0, comments: 0, messages: 0, files: 0, filesKept: 0, filesFailed: 0 };
  const period = config.eraseDeletedAfter;
  const { last, next, jumped } = eraseClock(db, at, up);
  const { clock } = next;
  if (!last || jumped || last.boot !== next.boot || Math.abs(at - last.at) >= CLOCK_SAVED_EVERY) setSetting(db, CLOCK, JSON.stringify(next));
  if (jumped) {
    const date = (t: number) => new Date(t * 1000).toISOString();
    console.warn(`Erasing deleted content paused: the clock went from ${date(last!.at)} to ${date(at)} since the last check, because it was changed or the machine was off. That time doesn't count, so what's waiting is erased that much later.`);
    return done;
  }
  await startWaits(db, clock, period, limits.rows);
  let left = limits.posts;
  for (const [kind, sql] of DUE) {
    while (left > 0 && db.isOpen) {
      const erased = tx(db, () => {
        const due = all<Omit<Due, 'kind'>>(db, sql, clock - period, Math.min(limits.chunk, left)).map((p) => ({ ...p, kind }));
        const pictures = queuedPictures(db, kind, due.map((p) => p.id));
        for (const p of due) erasePost(db, p, at, period);
        // The address of a poster's picture on Twist can have their name in it.
        for (const q of pictures) pictureSettled(db, q.workspace_id, q.url);
        if (due.length) blankCitations(db, due);
        return due.length;
      });
      if (!erased) break;
      done[COUNTED[kind]] += erased;
      left -= erased;
      await pause();
    }
  }
  if (!db.isOpen) return done;
  const files = await eraseFiles(db, config, clock, limits.files);
  for (const id of files.gone) await dropAvatarVariant(config, id);
  Object.assign(done, { files: files.gone.length, filesKept: files.kept, filesFailed: files.failed });
  if (!db.isOpen) return done;
  // Copies that aren't tied to one post: fetched link previews, stored API responses, and what
  // finished Twist sends saw in Twist.
  const old = at - Math.min(PREVIEW_CACHE_SEC, period);
  run(db, 'DELETE FROM link_previews WHERE url IN (SELECT url FROM link_previews WHERE fetched_at < ? LIMIT ?)', old, limits.rows);
  run(db, 'DELETE FROM idempotency_keys WHERE rowid IN (SELECT rowid FROM idempotency_keys WHERE created_at <= ? LIMIT ?)', at - IDEMPOTENCY_WINDOW_SEC, limits.rows);
  run(db, `UPDATE twist_sends SET remote = NULL, candidate_info = '{}' WHERE id IN (SELECT id FROM twist_sends
    WHERE created_at < ? AND status NOT IN ('attempting', 'quarantined', 'reviewing') AND (remote IS NOT NULL OR candidate_info != '{}') LIMIT ?)`, old, limits.rows);
  return done;
}

registerSweep('erase-deleted', async (deps, at) => {
  const n = await eraseDeleted(deps, at, ERASE_LIMITS, os.uptime());
  if (Object.values(n).some(Boolean)) {
    console.log(`Erased deleted content: ${n.threads} threads, ${n.comments} comments, ${n.messages} messages, ${n.files} files`
      + (n.filesKept ? `; ${n.filesKept} files still in use` : '') + (n.filesFailed ? `; ${n.filesFailed} files couldn't be removed, trying again in a day` : ''));
  }
});

type Row = { threads: number; comments: number; messages: number; files: number };
const emptyRow = (): Row => ({ threads: 0, comments: 0, messages: 0, files: 0 });

// What is waiting to be erased, by the day it's due (UTC). Reads only.
export function deletedContentReport(db: DB, config: Pick<Config, 'eraseDeletedAfter'>, at: number, up?: number) {
  const total = emptyRow();
  const erased = emptyRow();
  const days = new Map<string, Row>();
  // What the job hasn't seen yet starts its wait now.
  const { clock } = eraseClock(db, at, up).next;
  const add = (what: keyof Row, from: number, n: number) => {
    const due = at + from + config.eraseDeletedAfter - clock;
    const day = due <= at ? 'now' : new Date(due * 1000).toISOString().slice(0, 10);
    const row = days.get(day) ?? emptyRow();
    row[what] += n;
    total[what] += n;
    days.set(day, row);
  };
  const waits = (p: string) => `CASE WHEN ${p}.deleted = 1 THEN coalesce(${p}.erase_from, ${clock}) END`;
  // A comment goes with its thread, or earlier when it was deleted before it.
  const commentWaits = `min(coalesce(${waits('c')}, ${waits('t')}), coalesce(${waits('t')}, ${waits('c')}))`;
  const waiting: [keyof Row, string][] = [
    ['threads', `SELECT ${waits('t')} AS d, count(*) AS n FROM threads t WHERE deleted = 1 AND erased_at IS NULL GROUP BY d`],
    ['comments', `SELECT ${commentWaits} AS d, count(*) AS n FROM comments c JOIN threads t ON t.id = c.thread_id
      WHERE c.erased_at IS NULL AND (c.deleted = 1 OR t.deleted = 1) GROUP BY d`],
    ['messages', `SELECT ${waits('m')} AS d, count(*) AS n FROM conversation_messages m WHERE deleted = 1 AND erased_at IS NULL GROUP BY d`],
  ];
  for (const [what, sql] of waiting) for (const r of all<{ d: number; n: number }>(db, sql)) add(what, r.d, r.n);
  for (const [what, table] of [['threads', 'threads'], ['comments', 'comments'], ['messages', 'conversation_messages']] as const) {
    erased[what] = one<{ n: number }>(db, `SELECT count(*) AS n FROM ${table} WHERE erased_at IS NOT NULL`)!.n;
  }
  // A file is due with the last post that has it, when all of those are deleted, or a full wait after
  // a post let go of it if that's later.
  const fileWaits = `CASE f.erase_from WHEN 0 THEN ${clock - config.eraseDeletedAfter + DAY} ELSE coalesce(f.erase_from, ${clock}) END`;
  const files = all<{ id: string; d: number }>(db, `SELECT f.id, ${fileWaits} AS d FROM files f
      WHERE f.unlinked_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM file_refs r WHERE r.file_id = f.id)
    UNION ALL SELECT f.id, max(max(x.d), CASE WHEN f.unlinked_at IS NULL THEN 0 ELSE ${fileWaits} END) FROM (
      SELECT r.file_id, CASE r.target_type
        WHEN 'thread' THEN (SELECT ${waits('t')} FROM threads t WHERE t.id = r.target_id)
        WHEN 'comment' THEN (SELECT ${commentWaits} FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = r.target_id)
        WHEN 'message' THEN (SELECT ${waits('m')} FROM conversation_messages m WHERE m.id = r.target_id) END AS d
      FROM file_refs r) x JOIN files f ON f.id = x.file_id GROUP BY f.id HAVING count(*) = count(x.d)`);
  const shown = filesShown(db, files.map((f) => f.id), true);
  for (const f of files) if (!shown.has(f.id)) add('files', f.d, 1);
  const loose = all<{ id: string }>(db, 'SELECT id FROM files f WHERE unlinked_at IS NULL AND NOT EXISTS (SELECT 1 FROM file_refs r WHERE r.file_id = f.id)').map((f) => f.id);
  const looseShown = filesShown(db, loose);
  return {
    days: [...days].sort(([a], [b]) => (a === 'now' ? -1 : b === 'now' ? 1 : a < b ? -1 : 1)).map(([due, row]) => ({ due, ...row })),
    total,
    erased,
    looseFiles: loose.filter((id) => !looseShown.has(id)).length,
    oldPreviews: one<{ n: number }>(db, 'SELECT count(*) AS n FROM link_previews WHERE fetched_at < ?', at - Math.min(PREVIEW_CACHE_SEC, config.eraseDeletedAfter))!.n,
  };
}
