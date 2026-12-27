import { request } from './client.ts';
import type { Id } from './types.ts';

export interface TwistSyncSettings {
  enabled: boolean;
  twistWorkspaceId: number | null;
  clientId: string | null;
  hasClientSecret: boolean;
  hasSyncToken: boolean;
  syncTwistUserId: number | null;
  fallbackPrefix: string;
  redirectUri: string;
  hookUrl: string | null;
  hooksSubscribed: boolean;
  secretKeySet: boolean;
  scope: SyncScope;
}

export interface SyncScope {
  channelIds: Id[];
  dms: boolean;
  channels: { id: Id; name: string | null; twistId: number }[];
}

export interface SyncHold {
  kind: 'conversation';
  localId: Id;
  reason: string;
  at: number;
}

// Older posts still coming over from Twist, or ones it wouldn't return; since is the oldest it did return.
export interface TwistHistory {
  reading: boolean;
  missing: number;
  since: number | null;
}

export interface TwistSyncStatus {
  lastRunAt: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  lastCalls: number | null;
  lagSeconds: number | null;
  cycles: number;
  history: TwistHistory;
  pendingOutbox: number;
  pausedOutbox: number;
  failedOutbox: number;
  stuckOutbox: number;
  quarantined: number;
  holds: SyncHold[];
  cooldownUntil: number | null;
  connectedUsers: number;
  reauthUsers: number;
  pausedMappings: PausedMapping[];
}

export interface PausedMapping {
  kind: string;
  localId: Id;
  twistId: number;
  reason: string;
  at: number;
  missing: boolean;
}

export interface HeldSend {
  id: Id;
  outboxId: Id;
  kind: 'thread' | 'comment' | 'message';
  localId: Id;
  title: string | null;
  content: string | null;
  hidden: boolean;
  createdAt: number;
  confirmedId: number | null;
  candidates: Candidate[];
}

export interface Candidate {
  id: number;
  creator: number | null;
  postedAt: number | null;
  title: string | null;
  content: string | null;
  creatorName: string | null;
  exact: boolean | null;
  url: string | null;
}

export interface TwistSyncView {
  settings: TwistSyncSettings;
  status: TwistSyncStatus;
}

export interface TwistSyncLogEntry {
  id: Id;
  at: number;
  level: 'info' | 'conflict' | 'error';
  kind: string | null;
  localId: Id | null;
  twistId: number | null;
  message: string;
}

export interface TwistConnection {
  available: boolean;
  connected: boolean;
  needsReconnect: boolean;
  twistUserId: number | null;
  connectedAt: number | null;
  dmsSync: boolean;
  dmsImportedAt: number | null;
  history: TwistHistory;
}

export type TwistSyncPatch = {
  twistWorkspaceId?: number | null;
  clientId?: string | null;
  clientSecret?: string | null;
  syncToken?: string | null;
  fallbackPrefix?: string;
};

const base = (ws: Id) => `/workspaces/${ws}/sync/twist`;

export const syncApi = {
  get: (ws: Id) => request<TwistSyncView>('GET', base(ws)),
  update: (ws: Id, patch: TwistSyncPatch) => request<TwistSyncView>('PUT', base(ws), patch),
  enable: (ws: Id) => request<TwistSyncView>('POST', base(ws) + '/enable', {}),
  disable: (ws: Id) => request<TwistSyncView>('POST', base(ws) + '/disable', {}),
  runNow: (ws: Id) => request<TwistSyncView>('POST', base(ws) + '/run', {}),
  log: (ws: Id, before?: Id) => request<{ entries: TwistSyncLogEntry[] }>('GET', base(ws) + '/log', undefined, before ? { before } : undefined).then((r) => r.entries),
  me: (ws: Id) => request<TwistConnection>('GET', base(ws) + '/me'),
  connect: (ws: Id) => request<{ url: string }>('POST', base(ws) + '/connect', {}).then((r) => r.url),
  disconnect: (ws: Id) => request<void>('DELETE', base(ws) + '/me'),
  setScope: (ws: Id, channelIds: Id[], dms: boolean) => request<TwistSyncView>('PUT', base(ws) + '/scope', { channelIds, dms }),
  removeHere: (ws: Id, localId: Id) => request<TwistSyncView>('POST', base(ws) + '/mappings/remove-here', { localId }),
  resolveHold: (ws: Id, hold: SyncHold, action: 'local_only' | 'retry') =>
    request<TwistSyncView>('POST', base(ws) + '/holds/resolve', { kind: hold.kind, localId: hold.localId, action }),
  resume: (ws: Id, kind: string, localId: Id) => request<TwistSyncView>('POST', base(ws) + '/mappings/resume', { kind, localId }),
  held: (ws: Id) => request<{ items: HeldSend[] }>('GET', base(ws) + '/quarantine').then((r) => r.items),
  review: (ws: Id, id: Id, action: 'bind' | 'resend' | 'drop', opts: { twistId?: number; ruledOut?: number[] } = {}) =>
    request<void>('POST', base(ws) + '/quarantine/' + id, { action, ...opts, ...(action === 'resend' ? { confirmNone: true } : {}) }),
};
