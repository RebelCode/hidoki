import type { Billing } from '../billing/service.ts';
import type { ChannelSymbol } from './channel-symbols.ts';
import { all, jsonParse, now, type DB } from '../db/db.ts';
import type { ChannelRow, FileRow, GroupRow, InviteRow, Role, UserRow, WorkspaceRow } from '../db/rows.ts';
import { accentOf } from './accents.ts';
import { parseDnd } from './dnd.ts';

export const fileUrl = (id: string, name: string) => `/api/v1/files/${id}/${encodeURIComponent(name)}`;

// Avatars are drawn small, so their URL asks for the 192px copy. The bare file URL still serves the original.
export const avatarFileUrl = (id: string) => `${fileUrl(id, 'avatar')}?w=192`;

// Whether someone shows as AI: an agent, unless it's a plain app. For what people see only; what an
// agent may do goes by its kind.
export const isAiUser = (u: Pick<UserRow, 'kind' | 'app'> | null | undefined): boolean => u?.kind === 'agent' && !u.app;

// The email goes only where the caller says the viewer may see it (permissions.ts, emailHiddenFrom):
// the person themselves, an admin of a team they share, and coworkers when they display it.
export function userJson(u: UserRow, showEmail: boolean) {
  return {
    id: u.id,
    ...(showEmail ? { email: u.email } : {}),
    name: u.name,
    shortName: u.short_name,
    avatarUrl: u.avatar_file_id ? avatarFileUrl(u.avatar_file_id) : null,
    timezone: u.timezone,
    profession: u.profession,
    about: u.about,
    contact: u.contact,
    displayEmail: !!u.display_email,
    lang: u.lang,
    bot: !!u.bot,
    kind: u.kind ?? (u.bot ? 'integration' : 'human'),
    ai: isAiUser(u),
    removed: !!u.removed,
    pending: !!u.pending,
    away: u.away_type ? { type: u.away_type, from: u.away_from, to: u.away_to } : null,
    createdAt: u.created_at,
  };
}

export function meJson(u: UserRow) {
  return { ...userJson(u, true), langSet: !!u.lang_set, snoozeUntil: u.snooze_until && u.snooze_until > now() ? u.snooze_until : null, dnd: parseDnd(u.dnd), tourCompletedAt: u.tour_completed_at ?? null };
}

export function workspaceJson(w: WorkspaceRow, role?: Role, billing?: Pick<Billing, 'isReadOnly'> | null) {
  return {
    id: w.id,
    name: w.name,
    creator: w.creator,
    createdAt: w.created_at,
    avatarUrl: w.avatar_file_id ? avatarFileUrl(w.avatar_file_id) : null,
    defaultChannelId: w.default_channel_id,
    preventInviting: !!w.prevent_invites,
    preventGuests: !!w.prevent_guests,
    preventIntegrations: !!w.prevent_integrations,
    accent: accentOf(w.accent),
    linkPreviews: w.link_previews !== 0,
    aiEnabled: w.ai_enabled === 1,
    ...(billing ? { readOnly: billing.isReadOnly(w) } : {}),
    ...(role ? { role } : {}),
  };
}

type ChannelMemberRow = { user_id: number; favorited: number; muted_until: number | null; auto_read_daily: number; notify: ChannelNotify | null };

export type ChannelNotify = 'all' | 'mentions' | 'none';

export function channelJson(db: DB, ch: ChannelRow, viewerId: number) {
  const members = all<ChannelMemberRow>(db,
    'SELECT user_id, favorited, muted_until, auto_read_daily, notify FROM channel_members WHERE channel_id = ? ORDER BY user_id', ch.id);
  const me = members.find((m) => m.user_id === viewerId);
  return {
    id: ch.id,
    workspaceId: ch.workspace_id,
    name: ch.name,
    description: ch.description,
    creator: ch.creator,
    public: !!ch.public,
    archived: !!ch.archived,
    color: ch.color,
    icon: ch.icon,
    symbol: jsonParse<ChannelSymbol>(ch.symbol, null),
    logoUrl: ch.logo_file_id ? avatarFileUrl(ch.logo_file_id) : null,
    createdAt: ch.created_at,
    defaultRecipients: jsonParse<number[]>(ch.default_recipients, []),
    defaultGroups: jsonParse<number[]>(ch.default_groups, []),
    useDefaultRecipients: !!ch.use_default_recipients,
    memberIds: members.map((m) => m.user_id),
    isMember: !!me,
    favorited: !!me?.favorited,
    mutedUntil: me?.muted_until ?? null,
    autoReadDaily: !!me?.auto_read_daily,
    alerts: !!ch.alerts,
    notify: me?.notify ?? null,
  };
}

export function groupJson(db: DB, g: GroupRow) {
  return {
    id: g.id,
    workspaceId: g.workspace_id,
    name: g.name,
    description: g.description,
    createdAt: g.created_at,
    userIds: all<{ user_id: number }>(db, 'SELECT user_id FROM group_members WHERE group_id = ? ORDER BY user_id', g.id)
      .map((r) => r.user_id),
  };
}

export function inviteJson(i: InviteRow) {
  return {
    id: i.id,
    workspaceId: i.workspace_id,
    email: i.email,
    role: i.role,
    invitedBy: i.invited_by,
    createdAt: i.created_at,
    acceptedAt: i.accepted_at,
    expiresAt: i.expires_at,
    channelIds: jsonParse<number[]>(i.channel_ids, []),
  };
}

export function attachmentJson(f: FileRow) {
  return {
    fileId: f.id,
    url: fileUrl(f.id, f.file_name),
    fileName: f.file_name,
    mime: f.mime,
    size: f.size,
    ...(f.width != null && f.height != null ? { width: f.width, height: f.height } : {}),
  };
}
