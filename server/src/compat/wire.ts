import { httpUrl } from '../services/content.ts';
import { OUR_MENTIONS, parseMentions, replaceMentions, TWIST_MENTIONS } from '../services/mentions.ts';

export type Obj = Record<string, any>;

const GROUP_SHIFT = 2_000_000_000;

export const groupWire = (id: number): number => (id === 1 || id === 2 ? id + GROUP_SHIFT : id);
export const groupInternal = (id: number): number => (id === GROUP_SHIFT + 1 || id === GROUP_SHIFT + 2 ? id - GROUP_SHIFT : id);

const idIn = (target: string) => /\d+/.exec(target)![0];

export const mentionsOut = (md: string): string =>
  replaceMentions(md, OUR_MENTIONS, (name, target) =>
    (target.startsWith('mention://group/') ? `[${name}](twist-group-mention://${groupWire(Number(idIn(target)))})` : `[${name}](twist-mention://${idIn(target)})`));

export const mentionsIn = (md: string): string =>
  replaceMentions(md, TWIST_MENTIONS, (name, target) =>
    (target.startsWith('twist-group-') ? `[${name}](mention://group/${groupInternal(Number(idIn(target)))})` : `[${name}](mention://user/${idIn(target)})`));

const mentioned = (content: string, kind: 'user' | 'group'): number[] => {
  const { userIds, groupIds } = parseMentions(content);
  return kind === 'user' ? userIds : groupIds.map(groupWire);
};

const absolute = (publicUrl: string, url: string | null | undefined) =>
  url && url.startsWith('/') ? publicUrl + url : httpUrl(url);

export function attachmentOut(publicUrl: string, a: Obj): Obj {
  return {
    attachment_id: a.fileId ?? a.url ?? '',
    url_type: 'file',
    url: absolute(publicUrl, a.url),
    file_name: a.fileName ?? null,
    file_size: a.size ?? null,
    underlying_type: a.mime ?? null,
    title: a.title ?? a.fileName ?? null,
    description: a.description ?? null,
    image: httpUrl(a.image),
    image_width: a.width ?? null,
    image_height: a.height ?? null,
  };
}

const isHttp = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u);

export function attachmentIn(items: unknown): Obj[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((a: Obj): Obj[] => {
    if (!a || typeof a !== 'object') return [];
    const extra = {
      ...(a.file_name ? { fileName: String(a.file_name) } : {}),
      ...(a.underlying_type ? { mime: String(a.underlying_type) } : {}),
      ...(typeof a.file_size === 'number' ? { size: a.file_size } : {}),
      ...(a.title ? { title: String(a.title) } : {}),
      ...(a.description ? { description: String(a.description) } : {}),
    };
    if (a.attachment_id && !isHttp(a.attachment_id)) return [{ fileId: String(a.attachment_id) }];
    if (isHttp(a.url)) return [{ url: a.url, ...extra }];
    return [];
  });
}

type Ctx = { publicUrl: string };

export function userOut(u: Obj, defaultWorkspace?: number | null): Obj {
  return {
    id: u.id,
    name: u.name,
    short_name: u.shortName,
    first_name: String(u.name ?? '').split(' ')[0] || null,
    email: u.email,
    bot: !!u.bot,
    profession: u.profession || null,
    timezone: u.timezone,
    lang: u.lang,
    removed: !!u.removed,
    setup_pending: !!u.pending,
    ...(defaultWorkspace ? { default_workspace: defaultWorkspace } : {}),
    away_mode: u.away?.type
      ? { type: u.away.type, date_from: isoDay(u.away.from), date_to: isoDay(u.away.to) }
      : null,
  };
}

const isoDay = (ts: number | null | undefined) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : '');

export const workspaceOut = (w: Obj): Obj => ({
  id: w.id, name: w.name, creator: w.creator, created_ts: w.createdAt, default_channel: w.defaultChannelId ?? null,
});

export const workspaceUserOut = (u: Obj): Obj => ({
  ...userOut(u), user_type: u.role, version: 1,
});

export const groupOut = (g: Obj): Obj => ({ id: groupWire(g.id), name: g.name, workspace_id: g.workspaceId, user_ids: g.userIds, version: 1 });

const num = (v: unknown) => (typeof v === 'number' ? v : null);

export const channelOut = (ch: Obj): Obj => ({
  id: ch.id,
  name: ch.name,
  description: ch.description || null,
  creator: ch.creator,
  user_ids: ch.memberIds,
  color: num(ch.color),
  public: !!ch.public,
  workspace_id: ch.workspaceId,
  archived: !!ch.archived,
  created_ts: ch.createdAt,
  use_default_recipients: !!ch.useDefaultRecipients,
  default_groups: (ch.defaultGroups ?? []).map(groupWire),
  default_recipients: ch.defaultRecipients,
  is_favorited: !!ch.favorited,
  icon: num(ch.icon),
  version: 1,
});

export function threadOut(ctx: Ctx, t: Obj): Obj {
  const content = mentionsOut(t.content ?? '');
  return {
    id: t.id,
    title: t.title,
    content,
    creator: t.creator ?? 0,
    creator_name: t.mask?.name ?? null,
    channel_id: t.channelId,
    workspace_id: t.workspaceId,
    attachments: (t.attachments ?? []).map((a: Obj) => attachmentOut(ctx.publicUrl, a)),
    comment_count: t.commentCount,
    closed: !!t.closed,
    direct_mentions: mentioned(t.content ?? '', 'user'),
    direct_group_mentions: mentioned(t.content ?? '', 'group'),
    groups: (t.groups ?? []).map(groupWire),
    last_edited_ts: t.lastEditedAt ?? null,
    last_obj_index: t.lastObjIndex,
    last_updated_ts: t.lastUpdatedAt,
    muted_until_ts: t.mutedUntil ?? null,
    participants: t.participants ?? [],
    pinned: !!t.pinned,
    pinned_ts: t.pinnedAt ?? null,
    posted_ts: t.postedAt,
    reactions: t.reactions ?? {},
    recipients: t.recipients ?? [],
    snippet: t.snippet ?? '',
    snippet_creator: t.snippetCreator ?? t.creator ?? 0,
    snippet_mask_poster: t.mask?.name ?? null,
    snippet_mask_avatar_url: absolute(ctx.publicUrl, t.mask?.avatarUrl),
    starred: !!t.starred,
    is_saved: !!t.starred,
    is_archived: !!t.done,
    in_inbox: !!t.inInbox,
    system_message: t.systemMessage ?? null,
    actions: t.actions ?? [],
    version: 1,
  };
}

export function commentOut(ctx: Ctx, c: Obj): Obj {
  return {
    id: c.id,
    content: mentionsOut(c.content ?? ''),
    creator: c.creator ?? 0,
    creator_name: c.mask?.name ?? null,
    thread_id: c.threadId,
    channel_id: c.channelId,
    workspace_id: c.workspaceId,
    posted_ts: c.postedAt,
    last_edited_ts: c.lastEditedAt ?? null,
    obj_index: c.objIndex,
    attachments: (c.attachments ?? []).map((a: Obj) => attachmentOut(ctx.publicUrl, a)),
    reactions: c.reactions ?? {},
    recipients: c.recipients ?? [],
    groups: (c.groups ?? []).map(groupWire),
    direct_mentions: mentioned(c.content ?? '', 'user'),
    direct_group_mentions: mentioned(c.content ?? '', 'group'),
    system_message: c.systemMessage ?? null,
    deleted: false,
    version: 1,
  };
}

export const conversationOut = (v: Obj): Obj => ({
  id: v.id,
  workspace_id: v.workspaceId,
  title: v.title ?? null,
  creator: v.creator ?? 0,
  user_ids: v.userIds,
  last_obj_index: v.lastObjIndex,
  snippet: v.snippet ?? '',
  snippet_creators: v.snippetCreator != null ? [v.snippetCreator] : [],
  last_active_ts: v.lastActiveAt,
  archived: !!v.archived,
  created_ts: v.createdAt,
  muted_until_ts: v.mutedUntil ?? null,
  version: 1,
});

export function messageOut(ctx: Ctx, m: Obj): Obj {
  return {
    id: m.id,
    content: mentionsOut(m.content ?? ''),
    creator: m.creator ?? 0,
    creator_name: m.mask?.name ?? null,
    conversation_id: m.conversationId,
    workspace_id: m.workspaceId,
    posted_ts: m.postedAt,
    last_edited_ts: m.lastEditedAt ?? null,
    obj_index: m.objIndex,
    attachments: (m.attachments ?? []).map((a: Obj) => attachmentOut(ctx.publicUrl, a)),
    reactions: m.reactions ?? {},
    system_message: m.systemMessage ?? null,
    deleted: !!m.deleted,
    version: 1,
  };
}

export function searchOut(r: Obj): Obj {
  const type = r.kind === 'message' ? 'message' : r.kind === 'comment' ? 'comment' : r.kind === 'conversation' ? 'conversation' : 'thread';
  return {
    id: type + ':' + r.id,
    type,
    snippet: String(r.snippet ?? ''),
    snippet_creator_id: r.creator ?? 0,
    snippet_last_updated_ts: r.postedAt,
    thread_id: r.threadId ?? null,
    conversation_id: r.conversationId ?? null,
    comment_id: type === 'comment' ? r.id : null,
    channel_id: r.channelId ?? null,
    title: r.title ?? null,
  };
}
