import type { Channel, Id, PostInput } from '../api/types.ts';
import { joinList, t } from '../i18n/index.ts';

export type NotifyMode = 'default' | 'channel' | 'custom' | 'nobody';

export interface NotifyState {
  mode: NotifyMode;
  userIds: Id[];
  groupIds: Id[];
}

export const DEFAULT_NOTIFY: NotifyState = { mode: 'default', userIds: [], groupIds: [] };

export const NOTIFY_MANY_AT = 20;

export const NOTIFY_TEXT = {
  get label() { return t('lib.notify.notify'); },
  get tooltip() { return t('lib.notify.whoDoYouWant'); },
  get nobody() { return t('lib.notify.nobody'); },
  get everyone() { return t('lib.notify.everyoneInChannel'); },
  get custom() { return t('lib.notify.specificPeopleAndGroups'); },
  get commentSearch() { return t('lib.notify.whoNeedsToSee'); },
  get manyAction() { return t('lib.notify.postAnyway'); },
  get manyCancel() { return t('lib.notify.editRecipients'); },
  get commentNobodyTitle() { return t('lib.notify.areYouSureYou'); },
  get commentNobodyBody() { return t('lib.notify.theyMightMissYour'); },
  get threadNobodyTitle() { return t('lib.notify.areYouSureYou'); },
  get threadNobodyBody() { return t('lib.notify.theyMightMissYour2'); },
} as const;

export function normalizeNotify(s: NotifyState): NotifyState {
  if (s.mode === 'custom' && s.userIds.length === 0 && s.groupIds.length === 0) return { ...s, mode: 'nobody' };
  return s;
}

export function notifyPayload(raw: NotifyState, meId: Id | undefined): Pick<PostInput, 'recipients' | 'groups' | 'notifyAudience'> {
  const s = normalizeNotify(raw);
  if (s.mode === 'channel') return { notifyAudience: 'channel' };
  if (s.mode === 'custom') return { recipients: s.userIds, groups: s.groupIds };
  if (s.mode === 'nobody') return { recipients: meId === undefined ? [] : [meId] };
  return {};
}

// The other way: a saved notify choice (a template's) as the picker's state.
export function notifyFromPayload(p: { recipients?: Id[] | null; groups?: Id[] | null; notifyAudience?: string | null }, meId: Id | undefined): NotifyState | null {
  if (p.notifyAudience === 'channel') return { mode: 'channel', userIds: [], groupIds: [] };
  const userIds = p.recipients ?? [];
  const groupIds = p.groups ?? [];
  if (!userIds.length && !groupIds.length) return p.recipients ? { mode: 'nobody', userIds: [], groupIds: [] } : null;
  if (!groupIds.length && userIds.length === 1 && userIds[0] === meId) return { mode: 'nobody', userIds: [], groupIds: [] };
  return { mode: 'custom', userIds: userIds.filter((id) => id !== meId), groupIds };
}

export type NotifyWarning = { kind: 'nobody' } | { kind: 'many'; count: number } | null;

export function notifyWarning(raw: NotifyState, channelMemberIds: Id[] | undefined, meId: Id | undefined): NotifyWarning {
  const s = normalizeNotify(raw);
  if (s.mode === 'nobody') return { kind: 'nobody' };
  if (s.mode === 'channel' && channelMemberIds) {
    const count = channelMemberIds.filter((id) => id !== meId).length;
    if (count >= NOTIFY_MANY_AT) return { kind: 'many', count };
  }
  return null;
}

export function manyTitle(count: number): string {
  return t('lib.notify.notifyPeople', { count });
}

export function manyBody(count: number): string {
  return t('lib.notify.usingEveryoneInChannel', { count });
}

export function initialNotifyForChannel(channel: Pick<Channel, 'defaultRecipients' | 'defaultGroups' | 'useDefaultRecipients'> | undefined, meId: Id | undefined): NotifyState {
  if (!channel?.useDefaultRecipients) return DEFAULT_NOTIFY;
  const userIds = (channel.defaultRecipients ?? []).filter((id) => id !== meId);
  const groupIds = channel.defaultGroups ?? [];
  if (!userIds.length && !groupIds.length) return DEFAULT_NOTIFY;
  return { mode: 'custom', userIds, groupIds };
}

export function notifySummary(raw: NotifyState, defaultLabel: string, names: { users: (id: Id) => string; groups: (id: Id) => string }, channelCount?: number): string {
  const s = normalizeNotify(raw);
  if (s.mode === 'default') return defaultLabel;
  if (s.mode === 'channel') return channelCount ? t('lib.notify.everyoneInChannelCount', { length: channelCount }) : NOTIFY_TEXT.everyone;
  if (s.mode === 'nobody') return NOTIFY_TEXT.nobody;
  return joinList([...s.groupIds.map(names.groups), ...s.userIds.map(names.users)]);
}

export function plural(n: number, one: string, many: string): string {
  return n === 1 ? `${n} ${one}` : `${n} ${many}`;
}

// Twist's tag row: one chip per audience. "Everyone who interacted" and "Everyone in Channel" each
// list their people from the chip's chevron; groups list their members; a person is a chip of their own.
export type NotifyToken =
  | { key: string; kind: 'interacted' | 'channel'; label: string; memberIds: Id[] | undefined }
  | { key: string; kind: 'group'; id: Id; label: string; memberIds: Id[] }
  | { key: string; kind: 'user'; id: Id; label: string };

export interface NotifyContext {
  defaultLabel: string;
  defaultPeople?: Id[];
  channelPeople?: Id[];
  groupById: (id: Id) => { name: string; userIds: Id[] } | undefined;
  userName: (id: Id) => string;
}

export function notifyTokens(raw: NotifyState, ctx: NotifyContext): NotifyToken[] {
  const s = normalizeNotify(raw);
  if (s.mode === 'nobody') return [];
  if (s.mode === 'default') return [{ key: 'interacted', kind: 'interacted', label: ctx.defaultLabel, memberIds: ctx.defaultPeople }];
  if (s.mode === 'channel') {
    const n = ctx.channelPeople?.length;
    return [{ key: 'channel', kind: 'channel', label: n ? t('lib.notify.everyoneInChannelCount', { length: n }) : NOTIFY_TEXT.everyone, memberIds: ctx.channelPeople }];
  }
  return [
    ...s.groupIds.map((id): NotifyToken => ({ key: 'g' + id, kind: 'group', id, label: ctx.groupById(id)?.name ?? '?', memberIds: ctx.groupById(id)?.userIds ?? [] })),
    ...s.userIds.map((id): NotifyToken => ({ key: 'u' + id, kind: 'user', id, label: ctx.userName(id) })),
  ];
}

// Removing the last chip leaves nobody tagged, which the composer asks about before posting.
export function removeToken(raw: NotifyState, token: NotifyToken): NotifyState {
  if (token.kind === 'group') return normalizeNotify({ ...raw, groupIds: raw.groupIds.filter((id) => id !== token.id) });
  if (token.kind === 'user') return normalizeNotify({ ...raw, userIds: raw.userIds.filter((id) => id !== token.id) });
  return { mode: 'nobody', userIds: [], groupIds: [] };
}

export type TagOption =
  | { key: string; kind: 'interacted'; label: string }
  | { key: string; kind: 'channel'; label: string }
  | { key: string; kind: 'group'; id: Id; label: string; count: number }
  | { key: string; kind: 'user'; id: Id; label: string };

// What the Tag button offers: the two whole audiences, then groups and people, minus what's tagged.
export function tagOptions(raw: NotifyState, query: string, ctx: { defaultLabel: string; channelLabel: string; groups: { id: Id; name: string; userIds: Id[] }[]; people: { id: Id; name: string }[] }): TagOption[] {
  const s = normalizeNotify(raw);
  const q = query.trim().toLowerCase();
  const hit = (name: string) => !q || name.toLowerCase().includes(q);
  const out: TagOption[] = [];
  if (s.mode !== 'default' && hit(ctx.defaultLabel)) out.push({ key: 'interacted', kind: 'interacted', label: ctx.defaultLabel });
  if (s.mode !== 'channel' && hit(ctx.channelLabel)) out.push({ key: 'channel', kind: 'channel', label: ctx.channelLabel });
  const custom = s.mode === 'custom';
  for (const g of ctx.groups) if (!(custom && s.groupIds.includes(g.id)) && hit(g.name)) out.push({ key: 'g' + g.id, kind: 'group', id: g.id, label: g.name, count: g.userIds.length });
  for (const u of ctx.people) if (!(custom && s.userIds.includes(u.id)) && hit(u.name)) out.push({ key: 'u' + u.id, kind: 'user', id: u.id, label: u.name });
  return out;
}

// A whole audience replaces what's tagged; a person or group joins the others already picked.
export function addTag(raw: NotifyState, option: TagOption): NotifyState {
  if (option.kind === 'interacted' || option.kind === 'channel') return option.kind === 'interacted' ? DEFAULT_NOTIFY : { mode: 'channel', userIds: [], groupIds: [] };
  const base = normalizeNotify(raw).mode === 'custom' ? raw : { mode: 'custom' as const, userIds: [], groupIds: [] };
  if (option.kind === 'group') return { mode: 'custom', userIds: base.userIds, groupIds: [...base.groupIds, option.id] };
  return { mode: 'custom', userIds: [...base.userIds, option.id], groupIds: base.groupIds };
}
