import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { Events } from '../realtime/events.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { advanceRead, publishThreadStates, publishUnread } from './notify.ts';

// "Auto mark read daily" (channel_members.auto_read_daily): once a person's local day has rolled
// over, every unread thread in the channel is marked read for them, as POST /channels/:id/mark-all-read
// does, except threads that mention them. auto_read_day holds the last local day swept, so the sweep
// is idempotent and a restart picks up where it stopped.

const EVERY_MS = 10 * 60 * 1000;
const BATCH = 200;

export function localDay(timezone: string, at = now()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at * 1000);
  } catch {
    return new Date(at * 1000).toISOString().slice(0, 10);
  }
}

export function userTimezone(db: DB, userId: number): string {
  return one<{ timezone: string }>(db, 'SELECT timezone FROM users WHERE id = ?', userId)?.timezone ?? 'UTC';
}

export function localMidnight(timezone: string, at = now()): number {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at * 1000);
  } catch {
    return at - (at % 86400);
  }
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return at - (part('hour') * 3600 + part('minute') * 60 + part('second'));
}

type Due = { channel_id: number; user_id: number; workspace_id: number; timezone: string; auto_read_day: string | null };

function markChannelRead(deps: { db: DB; events: Events }, d: Due, cutoff: number): void {
  const { db } = deps;
  let after = 0;
  for (;;) {
    const rows = tx(db, () => {
      const rows = all<{ id: number; last_obj_index: number }>(db,
      `SELECT t.id, t.last_obj_index FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ?1
         WHERE t.channel_id = ?2 AND t.id > ?4 AND t.deleted = 0 AND t.last_updated_at < ?5 AND coalesce(s.last_read_obj_index, -1) < t.last_obj_index
         AND NOT EXISTS (
           SELECT 1 FROM mentions m WHERE m.user_id = ?1 AND (
             (m.target_type = 'thread' AND m.target_id = t.id AND coalesce(s.last_read_obj_index, -1) < 0)
             OR (m.target_type = 'comment' AND m.target_id IN (
               SELECT c.id FROM comments c WHERE c.thread_id = t.id AND c.deleted = 0 AND c.obj_index > coalesce(s.last_read_obj_index, -1)))))
         ORDER BY t.id LIMIT ?3`, d.user_id, d.channel_id, BATCH, after, cutoff);
      if (!rows.length) return rows;
      for (const r of rows) {
        advanceRead(db, r.id, d.user_id, r.last_obj_index);
        enqueueTwist(db, d.workspace_id, { kind: 'thread_state', localId: r.id, op: 'set', userId: d.user_id, payload: { read: true, objIndex: r.last_obj_index } });
      }
      return rows;
    });
    if (!rows.length) return;
    after = rows[rows.length - 1].id;
    publishThreadStates(deps, d.workspace_id, rows.map((r) => r.id), d.user_id);
    if (rows.length < BATCH) return;
  }
}

export function sweepAutoRead(deps: { db: DB; events: Events }, at = now()): number {
  const { db } = deps;
  const due = all<Due>(db,
    `SELECT m.channel_id, m.user_id, c.workspace_id, u.timezone, m.auto_read_day FROM channel_members m
     JOIN users u ON u.id = m.user_id AND u.removed = 0 JOIN channels c ON c.id = m.channel_id
     WHERE m.auto_read_daily = 1 ORDER BY m.user_id, m.channel_id`)
    .filter((d) => d.auto_read_day === null || localDay(d.timezone, at) > d.auto_read_day);
  const touched = new Map<number, Set<number>>();
  for (const d of due) {
    markChannelRead(deps, d, localMidnight(d.timezone, at));
    run(db, 'UPDATE channel_members SET auto_read_day = ? WHERE channel_id = ? AND user_id = ?', localDay(d.timezone, at), d.channel_id, d.user_id);
    const users = touched.get(d.workspace_id) ?? new Set<number>();
    touched.set(d.workspace_id, users.add(d.user_id));
  }
  for (const [ws, users] of touched) publishUnread(deps, ws, users);
  return due.length;
}

export function startAutoRead(deps: { db: DB; events: Events }, everyMs = EVERY_MS): { stop(): void } {
  const tick = () => {
    if (!deps.db.isOpen) return void stop();
    try {
      sweepAutoRead(deps);
    } catch (err) {
      console.error('auto mark read failed', err);
    }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref();
  const startup = setTimeout(tick, 0);
  startup.unref();
  const stop = () => {
    clearInterval(timer);
    clearTimeout(startup);
  };
  return { stop };
}
