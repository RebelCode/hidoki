export type SystemLookup = (kind: 'user' | 'channel' | 'thread' | 'comment', sourceId: number) => number | null | undefined;

const INITIATOR = ['initiator', 'initiatorId', 'initiatorName'];
const TITLES = ['oldTitle', 'newTitle', 'title'];
const MEMBER = ['userId', 'userName'];

const FIELDS: Record<string, string[]> = {
  THREAD_CLOSED: INITIATOR,
  THREAD_REOPENED: INITIATOR,
  THREAD_MOVED: [...INITIATOR, 'channelId', 'channelName'],
  THREAD_PINNED: [...INITIATOR, 'channelId', 'channelName'],
  THREAD_UNPINNED: [...INITIATOR, 'channelId', 'channelName'],
  THREAD_TITLE_UPDATED: [...INITIATOR, ...TITLES],
  THREAD_RENAMED: [...INITIATOR, ...TITLES],
  REFERENCE: [...INITIATOR, 'channelId', 'threadId', 'commentId'],
  THREAD_REFERENCE: [...INITIATOR, 'channelId', 'threadId', 'commentId'],
  TITLE_SET: [...INITIATOR, ...TITLES],
  TITLE_CHANGED: [...INITIATOR, ...TITLES],
  TITLE_REMOVED: INITIATOR,
  CONVERSATION_TITLE_SET: [...INITIATOR, ...TITLES],
  CONVERSATION_TITLE_CHANGED: [...INITIATOR, ...TITLES],
  CONVERSATION_TITLE_REMOVED: INITIATOR,
  USER_ADDED: [...INITIATOR, ...MEMBER],
  USER_REMOVED: [...INITIATOR, ...MEMBER],
  USER_LEFT: INITIATOR,
  CONVERSATION_USER_ADDED: [...INITIATOR, ...MEMBER],
  CONVERSATION_USER_REMOVED: [...INITIATOR, ...MEMBER],
  CONVERSATION_USER_LEFT: INITIATOR,
  USER_NOT_FOUND: [],
  CONVERSATION_USER_NOT_FOUND: [],
  INTEGRATION_INSTALLED: [...INITIATOR, 'integrationName'],
  INTEGRATION_UNINSTALLED: [...INITIATOR, 'integrationName'],
  INTEGRATION_PAUSED: ['integrationName'],
  INTEGRATION_REACTIVATED: ['integrationName'],
  GENERAL_THREAD_CREATED: [],
};

const ID_KIND: Record<string, 'user' | 'channel' | 'thread' | 'comment'> = {
  initiator: 'user', initiatorId: 'user', userId: 'user', channelId: 'channel', threadId: 'thread', commentId: 'comment',
};

const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

export function isTwistMask(sm: unknown): boolean {
  const s = sm as Record<string, unknown> | null;
  return !!s && typeof s === 'object' && (!!s.mask_type || !!s.maskType || s.type === 'USER_MASK');
}

export function normalizeTwistSystem(sm: unknown, lookup: SystemLookup): string | null {
  if (!sm || typeof sm !== 'object' || isTwistMask(sm)) return null;
  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sm as Record<string, unknown>)) flat[camel(k)] = v;
  if (typeof flat.type !== 'string' || !flat.type) return null;
  const out: Record<string, unknown> = { type: flat.type };
  for (const key of FIELDS[flat.type] ?? []) {
    const v = flat[key];
    const kind = ID_KIND[key];
    if (kind) {
      const local = typeof v === 'number' ? lookup(kind, v) : null;
      if (typeof local === 'number') out[key] = local;
    } else if (typeof v === 'string' || typeof v === 'number') {
      out[key] = v;
    }
  }
  return JSON.stringify(out);
}
