import { z } from 'zod';
import { all, now, one, run, type DB } from '../db/db.ts';

// Twist's notification levels (settings.notifications.options), one per surface.
export const LEVELS = ['all', 'threads', 'messages', 'privateMessagesAndDirectMentions', 'directMentions', 'privateMessages', 'none'] as const;
export type Level = (typeof LEVELS)[number];

// Twist shows "Immediately" and "After N minutes"; its exact steps aren't in the strings, so these are ours.
export const MOBILE_DELAYS = [0, 1, 5, 10, 15, 30, 60] as const;

export type NotificationSettings = { desktop: Level; mobile: Level; email: Level; mobileDelay: number };

// Email starts off so a server upgrade never begins mailing people.
export const DEFAULT_SETTINGS: NotificationSettings = { desktop: 'all', mobile: 'all', email: 'none', mobileDelay: 0 };

export const levelSchema = z.enum(LEVELS);
export const settingsSchema = z.object({
  desktop: levelSchema,
  mobile: levelSchema,
  email: levelSchema,
  mobileDelay: z.number().int().refine((n) => (MOBILE_DELAYS as readonly number[]).includes(n), `One of ${MOBILE_DELAYS.join(', ')} minutes`),
});

type Row = { user_id: number; desktop: Level; mobile: Level; email: Level; mobile_delay: number };
const fromRow = (r: Row): NotificationSettings => ({ desktop: r.desktop, mobile: r.mobile, email: r.email, mobileDelay: r.mobile_delay });

export function getNotificationSettings(db: DB, userId: number, workspaceId: number): NotificationSettings {
  const r = one<Row>(db, 'SELECT * FROM notification_settings WHERE user_id = ? AND workspace_id = ?', userId, workspaceId);
  return r ? fromRow(r) : { ...DEFAULT_SETTINGS };
}

export function notificationSettingsFor(db: DB, userIds: number[], workspaceId: number): Map<number, NotificationSettings> {
  const found = new Map(all<Row>(db,
    'SELECT * FROM notification_settings WHERE workspace_id = ? AND user_id IN (SELECT value FROM json_each(?))',
    workspaceId, JSON.stringify(userIds)).map((r) => [r.user_id, fromRow(r)] as const));
  return new Map(userIds.map((id) => [id, found.get(id) ?? { ...DEFAULT_SETTINGS }]));
}

export function setNotificationSettings(db: DB, userId: number, workspaceId: number, patch: Partial<NotificationSettings>): NotificationSettings {
  const next = { ...getNotificationSettings(db, userId, workspaceId), ...patch };
  run(db,
    `INSERT INTO notification_settings (user_id, workspace_id, desktop, mobile, email, mobile_delay, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, workspace_id) DO UPDATE SET desktop = excluded.desktop, mobile = excluded.mobile, email = excluded.email,
       mobile_delay = excluded.mobile_delay, updated_at = excluded.updated_at`,
    userId, workspaceId, next.desktop, next.mobile, next.email, next.mobileDelay, now());
  return next;
}

export type Arrival = {
  // A mention (someone tagged you), wherever it was written.
  mention: boolean;
  origin: 'thread' | 'message';
  // A message in a conversation with exactly two people.
  oneOnOne: boolean;
};

export function levelAllows(level: Level, a: Arrival): boolean {
  const privateMessage = a.origin === 'message' && a.oneOnOne;
  switch (level) {
    case 'all': return true;
    case 'none': return false;
    case 'threads': return a.origin === 'thread';
    case 'messages': return a.origin === 'message';
    case 'directMentions': return a.mention;
    case 'privateMessages': return privateMessage;
    case 'privateMessagesAndDirectMentions': return a.mention || privateMessage;
  }
}
