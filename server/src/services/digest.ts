import { BRAND } from '../brand.ts';
import type { Config } from '../config.ts';
import { all, now, run, type DB } from '../db/db.ts';
import { isLocale, type Locale } from '../i18n/locales.ts';
import { mailText } from '../i18n/mail.ts';
import type { Mailer } from '../mailer.ts';
import { alreadyRead, stillDeliverable, type NotifyInput } from './notify.ts';

// "Bundled into an hourly digest" (settings.notifications.emailFieldDescription): notifyUsers queues a
// row for each person whose email level lets a notification through; once an hour the digest mails
// everything still unread and clears the queue.

const DIGEST_EVERY_MS = 3600 * 1000;
const KEEP_S = 7 * 86400;
const LISTED = 50;

type Queued = Pick<NotifyInput, 'workspaceId' | 'title' | 'body' | 'url' | 'threadId' | 'conversationId' | 'targetType' | 'targetId'>;
type Row = {
  id: number; user_id: number; workspace_id: number; thread_id: number | null; conversation_id: number | null;
  target_type: NotifyInput['targetType'] | null; target_id: number | null; title: string; body: string; url: string;
};

export function queueDigest(db: DB, userIds: number[], n: Queued): void {
  const t = now();
  for (const id of userIds) {
    run(db, 'INSERT INTO notification_digest (user_id, workspace_id, thread_id, conversation_id, target_type, target_id, title, body, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, n.workspaceId, n.threadId ?? null, n.conversationId ?? null, n.targetType ?? null, n.targetId ?? null, n.title, n.body, n.url, t);
  }
}

export function digestText(config: Pick<Config, 'publicUrl'>, workspaces: Map<number, { name: string; rows: Row[] }>, lang: Locale = 'en'): string {
  const parts: string[] = [];
  for (const { name, rows } of workspaces.values()) {
    parts.push(mailText(lang, 'digest.heading', { count: rows.length, workspace: name }));
    for (const r of rows.slice(0, LISTED)) parts.push(`\n${r.title}\n${r.body}\n${r.url}`);
    if (rows.length > LISTED) parts.push('\n' + mailText(lang, 'digest.more', { count: rows.length - LISTED }));
    parts.push('');
  }
  parts.push(mailText(lang, 'digest.settings', { url: `${config.publicUrl}/settings/notifications` }));
  return parts.join('\n');
}

// Sends one mail per person with what they haven't read by now. Without SMTP nothing is sent and
// the queue only ages out.
export async function sendDigests(deps: { db: DB; config: Config; mailer: Mailer }): Promise<{ sent: number }> {
  const { db, mailer } = deps;
  run(db, 'DELETE FROM notification_digest WHERE created_at < ?', now() - KEEP_S);
  if (!mailer.enabled) return { sent: 0 };
  const queued = all<Row>(db, 'SELECT * FROM notification_digest ORDER BY id');
  const byUser = new Map<number, Row[]>();
  for (const r of queued) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);
  let sent = 0;
  for (const [userId, rows] of byUser) {
    const person = all<{ email: string; name: string; removed: number; pending: number; lang: string }>(db, 'SELECT email, name, removed, pending, lang FROM users WHERE id = ?', userId)[0];
    // Only what they haven't read and may still see: they may have left the team, lost the channel,
    // or the post may be gone since it was queued.
    const unread = rows.filter((r) => {
      const n = { workspaceId: r.workspace_id, threadId: r.thread_id ?? undefined, conversationId: r.conversation_id ?? undefined, targetType: r.target_type ?? undefined, targetId: r.target_id ?? undefined };
      return !alreadyRead(db, userId, n) && stillDeliverable(db, userId, n);
    });
    if (person && !person.removed && !person.pending && unread.length > 0) {
      const workspaces = new Map<number, { name: string; rows: Row[] }>();
      for (const r of unread) {
        const w = workspaces.get(r.workspace_id) ?? { name: all<{ name: string }>(db, 'SELECT name FROM workspaces WHERE id = ?', r.workspace_id)[0]?.name ?? BRAND.name, rows: [] };
        w.rows.push(r);
        workspaces.set(r.workspace_id, w);
      }
      const lang = isLocale(person.lang) ? person.lang : 'en';
      try {
        await mailer.send({
          to: person.email,
          subject: mailText(lang, 'digest.subject', { brand: BRAND.name, count: unread.length }),
          text: digestText(deps.config, workspaces, lang),
        });
        sent++;
      } catch (err) {
        console.error('digest email failed', err);
        continue;
      }
    }
    run(db, 'DELETE FROM notification_digest WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map((r) => r.id)));
  }
  return { sent };
}

export function startDigest(deps: { db: DB; config: Config; mailer: Mailer }, everyMs = DIGEST_EVERY_MS): { stop(): void } {
  const timer = setInterval(() => {
    if (!deps.db.isOpen) return void clearInterval(timer);
    void sendDigests(deps).catch((err) => console.error('digest failed', err));
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
