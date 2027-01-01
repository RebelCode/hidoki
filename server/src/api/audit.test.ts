import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mock, test } from 'node:test';
import { all, getSetting, nextId, now, one, run, tx } from '../db/db.ts';
import type { ChannelRow } from '../db/rows.ts';
import { createCommentRecord } from '../routes/comments.ts';
import { createThreadRecord } from '../routes/threads.ts';
import { issueCredential } from '../auth/credentials.ts';
import { hashToken } from '../auth/crypto.ts';
import { createSession } from '../auth/sessions.ts';
import { createAgentRecord } from '../services/agents.ts';
import { postMessage } from '../services/conversations.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { insertUser } from '../services/users.ts';
import { createWorkspace } from '../services/workspaces.ts';
import { twistClientSecretAad, twistTokenAad, twistUserTokenAad } from '../services/stored-secrets.ts';
import { twistSync } from '../sync/twist/engine.ts';
import { MISSING_THREAD } from '../sync/twist/pull.ts';
import { seal } from '../sync/twist/secrets.ts';
import { ensureSyncRow, putMap, updateSync } from '../sync/twist/store.ts';
import { FAKE_HOST, routeFetch } from '../sync/twist/testkit.ts';
import { auditHash, noteAudit, pruneAudit } from './audit.ts';
import { TokenBucket } from '../ratelimit.ts';
import { registeredRoutes } from './registry.ts';
import { makeApiApp } from './testkit.ts';
import { enqueuePing, insertEndpoint, READ_SCOPES } from '../services/webhook-delivery.ts';
import { commandHash } from '../services/approvals.ts';
import { importRuntime } from '../routes/import.ts';
import { insertJob } from '../services/jobs.ts';
import { saveConnection } from '../integrations/connections.ts';
import { savePrivateSite } from '../integrations/private-sites.ts';
import { fakeWordpressOrg } from '../integrations/wporg.testkit.ts';
import { fakeProviders, GH_TOKEN, NOTION_TOKEN, PAGE_ID } from '../integrations/integrations.testkit.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
type AuditRow = { id: number; workspace_id: number | null; operation_id: string; request_id: string; actor_user_id: number | null;
  actor_kind: string; credential_id: number | null; ip: string | null; user_agent: string | null; idempotency_key: string | null;
  target_type: string | null; target_id: number | null; changed_fields: string | null; at: number; status: string };

// The walk makes one write per mutating operation in a row, more than a session's write bucket holds.
// setup() puts the bucket on this clock, and call() moves it on a second whenever the bucket is empty:
// the walk waits for a token at the real limit without the wall-clock wait.
let writeClock = 0;

async function call(app: App, method: string, url: string, opts: { bearer?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  for (let waited = 0; ; waited++) {
    const res = await send(app, method, url, opts);
    if (res.status !== 429 || waited >= 60) return res;
    writeClock += 1000;
  }
}

async function send(app: App, method: string, url: string, opts: { bearer?: string; body?: unknown; headers?: Record<string, string> }) {
  const headers: Record<string, string> = { 'x-requested-with': 'hidoki', ...opts.headers };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  // A FormData body goes as multipart, for the upload routes.
  const form = opts.body instanceof FormData;
  if (opts.body !== undefined && !form) headers['content-type'] = 'application/json';
  const res = await app.request(url, { method, headers, body: opts.body === undefined ? undefined : form ? opts.body as FormData : JSON.stringify(opts.body) });
  return { status: res.status, requestId: res.headers.get('x-request-id') ?? '', text: await res.text() };
}

const rowsFor = (db: Parameters<typeof all>[0], requestId: string) => all<AuditRow>(db, 'SELECT * FROM audit_log WHERE request_id = ?', requestId);

async function setup(overrides = {}) {
  const t = makeApiApp(overrides);
  const buckets = t.deps.buckets as { post: TokenBucket };
  writeClock = Date.now();
  buckets.post = new TokenBucket(buckets.post.capacity, buckets.post.perSecond, { now: () => writeClock });
  const { user, workspace, token } = await setupAdmin(t as any);
  const channel = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', workspace.id)!;
  // createCredential and rotateCredential need a session re-authenticated in the last 10 minutes.
  const reauth = await call(t.app, 'POST', '/api/v1/me/reauth', { bearer: token, body: { password: 'correct horse' } });
  if (reauth.status !== 200) throw new Error(`reauth failed: ${reauth.status} ${reauth.text}`);
  return { t, user, workspace, session: token, channelId: channel.id };
}

// Every mutating operation in the registry needs a fixture here that makes it succeed. A package
// that adds a mutating operation adds its fixture, so no write can join the registry unaudited.
// bearer: an operation that only another kind of credential may call (exchangeLegacyToken) names its own.
type Fixture = (s: Awaited<ReturnType<typeof setup>>, n: number) => { path: string; body?: unknown; bearer?: string };
const ownPat = (s: Awaited<ReturnType<typeof setup>>) => {
  s.t.mint(s.user.id, { kind: 'pat', scopes: ['threads:read'] });
  return one<{ id: number }>(s.t.db, 'SELECT max(id) AS id FROM credentials')!.id;
};
const walkAgent = (s: Awaited<ReturnType<typeof setup>>, n: number) =>
  createAgentRecord(s.t.db, { workspaceId: s.workspace.id, ownerId: s.user.id, name: `Fixture Bot ${n}` });
const walkKey = (s: Awaited<ReturnType<typeof setup>>, agentId: number) =>
  issueCredential(s.t.db, { userId: agentId, kind: 'agk', scopes: ['threads:read'], workspaceId: s.workspace.id }).id;
type Setup = Awaited<ReturnType<typeof setup>>;
const freshThread = (s: Setup) => createThreadRecord(s.t.deps, {
  channel: one<ChannelRow>(s.t.db, 'SELECT * FROM channels WHERE id = ?', s.channelId)!, title: 'walk', content: 'x', creatorId: s.user.id, creatorName: s.user.name,
}).id;
const walkShortcut = (s: Setup, n: number) => Number(run(s.t.db,
  "INSERT INTO shortcuts (user_id, workspace_id, keys, kind, target, created_at, updated_at) VALUES (?, ?, ?, 'place', '{\"place\":\"saved\"}', 0, 0)",
  s.user.id, s.workspace.id, `walk-${n}`).lastInsertRowid);
const walkScheduled = (s: Setup) => Number(run(s.t.db,
  "INSERT INTO scheduled_posts (workspace_id, user_id, kind, thread_id, content, send_at, created_at, updated_at) VALUES (?, ?, 'comment', ?, 'later', ?, 0, 0)",
  s.workspace.id, s.user.id, freshThread(s), now() + 3600).lastInsertRowid);
const walkPoll = (s: Setup) => {
  const t = createThreadRecord(s.t.deps, {
    channel: one<ChannelRow>(s.t.db, 'SELECT * FROM channels WHERE id = ?', s.channelId)!, title: 'walk', content: 'x', creatorId: s.user.id, creatorName: s.user.name,
    poll: { question: 'Which day?', options: ['Tue', 'Fri'] },
  });
  return one<{ id: number; o: number }>(s.t.db, 'SELECT p.id, min(o.id) AS o FROM polls p JOIN poll_options o ON o.poll_id = p.id WHERE p.target_id = ? AND p.target_type = ?', t.id, 'thread')!;
};
const walkTemplate = (s: Setup, n: number) => Number(run(s.t.db,
  "INSERT INTO thread_templates (workspace_id, channel_id, name, title, content, created_by, created_at, updated_at) VALUES (?, ?, ?, 'Walk {date}', 'x', ?, 0, 0)",
  s.workspace.id, s.channelId, `walk-${n}`, s.user.id).lastInsertRowid);
const walkRecurring = (s: Setup) => Number(run(s.t.db,
  `INSERT INTO recurring_threads (workspace_id, channel_id, author_id, title, content, rule, timezone, starts_at, next_at, created_at, updated_at)
   VALUES (?, ?, ?, 'Walk', 'x', '{"freq":"weekly","interval":1,"weekdays":[1],"time":"09:00"}', 'UTC', ?, ?, 0, 0)`,
  s.workspace.id, s.channelId, s.user.id, now() + 86400, now() + 86400).lastInsertRowid);
const walkPlugin = (s: Setup, n: number) => Number(run(s.t.db,
  `INSERT INTO wporg_subscriptions (workspace_id, channel_id, slug, topics, reviews, user_id, created_by, created_at, updated_at)
   VALUES (?, ?, ?, 1, 1, 0, ?, 0, 0)`, s.workspace.id, s.channelId, `walked-${n}`, s.user.id).lastInsertRowid);
const walkRepo = (s: Setup, n: number) => Number(run(s.t.db,
  `INSERT INTO github_subscriptions (workspace_id, channel_id, repo, events, token_hash, secret, user_id, created_by, created_at, updated_at)
   VALUES (?, ?, ?, '["issues"]', ?, 'x', 0, ?, 0, 0)`, s.workspace.id, s.channelId, `acme/walked-${n}`, `walked-${n}`, s.user.id).lastInsertRowid);
// A self-assigned follow-up on a fresh thread: the walking admin is assignee, creator and admin.
const walkFollowUp = (s: Setup) => {
  const threadId = freshThread(s);
  return Number(run(s.t.db,
    "INSERT INTO follow_ups (workspace_id, target_type, target_id, thread_id, assignee_id, creator_id, created_at) VALUES (?, 'thread', ?, ?, ?, ?, 0)",
    s.workspace.id, threadId, threadId, s.user.id, s.user.id).lastInsertRowid);
};
const freshComment = (s: Setup) => createCommentRecord(s.t.deps, {
  thread: one(s.t.db, 'SELECT * FROM threads WHERE id = ?', freshThread(s))!, content: 'c', creatorId: s.user.id, creatorName: s.user.name,
}).id;
// A post showing a link preview (or one removed, to restore from the cache).
const withPreview = (s: { t: { db: Parameters<typeof run>[0] } }, table: string, id: number, hidden: boolean) => {
  const url = 'https://docs.example/walk';
  run(s.t.db, "INSERT OR REPLACE INTO link_previews (url, status, title, site_name, fetched_at) VALUES (?, 'ok', 'Walk', 'docs.example', 0)", url);
  run(s.t.db, `UPDATE ${table} SET link_preview = ? WHERE id = ?`,
    JSON.stringify(hidden ? { url, hidden: true } : { url, title: 'Walk', description: null, siteName: 'docs.example', imageUrl: null }), id);
  return id;
};
const spareChannel = (s: Setup, n: number) => tx(s.t.db, () => {
  const id = nextId(s.t.db, 'channels');
  run(s.t.db, 'INSERT INTO channels (id, workspace_id, name, creator, public, created_at) VALUES (?, ?, ?, ?, 1, ?)', id, s.workspace.id, `walk-${n}`, s.user.id, now());
  return id;
});
const threadPath = (action: string) => (s: Setup) => ({ path: `/threads/${freshThread(s)}/${action}`, body: {} });
// The author is in the channel, as an agent posting there would be: a click only reaches an author who can see the post.
const buttonPost = (s: Setup, authorId: number) => (run(s.t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', s.channelId, authorId), createCommentRecord(s.t.deps, {
  thread: one(s.t.db, 'SELECT * FROM threads WHERE id = ?', freshThread(s))!, content: 'pick', creatorId: authorId, creatorName: 'Fixture Bot',
  parts: [{ type: 'actions', elements: [{ type: 'button', actionId: 'go', label: 'Go', style: 'default' }] }],
}).id);
// A click on the caller's own post, so the session walking the registry is the author who answers it.
const walkInteraction = (s: Setup) => Number(run(s.t.db,
  `INSERT INTO interactions (workspace_id, target_type, target_id, target_version, action_id, user_id, agent_user_id, created_at)
   VALUES (?, 'comment', ?, 1, 'go', ?, ?, 0)`, s.workspace.id, freshComment(s), s.user.id, s.user.id).lastInsertRowid);
// DM fixtures: people and a conversation written straight to the database, so each call can
// succeed again inside the rollback test.
type S = Awaited<ReturnType<typeof setup>>;
const person = (s: S, label: string) => {
  const id = one<{ id: number }>(s.t.db, 'SELECT coalesce(max(id), 0) + 1 AS id FROM users')!.id;
  run(s.t.db, 'INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, 0)', id, `${label}-${id}@example.com`, label);
  run(s.t.db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)", s.workspace.id, id);
  return id;
};
const dms = new WeakMap<S, { conv: number; peer: number }>();
const dm = (s: S) => {
  let d = dms.get(s);
  if (!d) {
    const peer = person(s, 'peer');
    const conv = one<{ id: number }>(s.t.db, 'SELECT coalesce(max(id), 0) + 1 AS id FROM conversations')!.id;
    run(s.t.db, "INSERT INTO conversations (id, workspace_id, title, creator, created_at, last_active_at) VALUES (?, ?, 'walk', ?, 0, 0)", conv, s.workspace.id, s.user.id);
    for (const uid of [s.user.id, peer]) run(s.t.db, 'INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)', conv, uid);
    dms.set(s, (d = { conv, peer }));
  }
  return d;
};
const message = (s: S) => postMessage(s.t.deps, { conversationId: dm(s).conv, creator: s.user.id, content: 'walk' }).id;
const member = (s: S) => {
  const uid = person(s, 'member');
  run(s.t.db, 'INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)', dm(s).conv, uid);
  return uid;
};

const ownEndpoint = (s: Awaited<ReturnType<typeof setup>>) => insertEndpoint(s.t.db, s.t.config, {
  workspaceId: s.workspace.id, ownerUserId: s.user.id, url: 'https://93.184.215.14/hook', types: ['thread.created'], createdBy: s.user.id,
  reach: { scopes: READ_SCOPES, channelIds: null },
}).id;

const workspaceEndpoint = (s: Awaited<ReturnType<typeof setup>>) => insertEndpoint(s.t.db, s.t.config, {
  workspaceId: s.workspace.id, ownerUserId: s.user.id, url: 'https://93.184.215.14/hook', types: ['thread.created'], createdBy: s.user.id,
  reach: { scopes: READ_SCOPES, channelIds: null }, kind: 'workspace', grants: { channelIds: [s.channelId], conversationIds: [] },
}).id;
// A finished delivery, so a redelivery has something to queue again.
const finishedDelivery = (s: Awaited<ReturnType<typeof setup>>) => {
  const ping = enqueuePing(s.t.db, { id: ownEndpoint(s), workspace_id: s.workspace.id });
  run(s.t.db, "UPDATE webhook_deliveries SET status = 'failed' WHERE id = ?", ping.deliveryId);
  return ping.deliveryId;
};

// A run for one of the walk's agents, written straight to the database in the state the operation needs.
const walkRun = (s: Setup, n: number, state: 'pending' | 'working' | 'stopping') => {
  const agent = walkAgent(s, n);
  const thread = freshThread(s);
  const t = now();
  const held = state !== 'pending';
  return Number(run(s.t.db,
    `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, channel_id, status, generation, lease_until,
       cancel_requested_at, created_at, updated_at) VALUES (?, ?, 'mention', ?, 'thread', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    agent, s.workspace.id, `walk:${n}`, thread, thread, s.channelId, held ? 'working' : 'pending', held ? 1 : 0, held ? t + 600 : null,
    state === 'stopping' ? t : null, t, t).lastInsertRowid);
};
// Approval fixtures: a custom request written straight to the database in the state each move needs.
const walkCommand = { walk: true };
const walkApproval = (s: S, status: string, requestedBy: number) => Number(run(s.t.db,
  `INSERT INTO approvals (workspace_id, requested_by, kind, title, command, command_hash, approvers, status, expires_at, created_at, updated_at)
   VALUES (?, ?, 'custom', 'walk', ?, ?, '{"admins":true}', ?, ?, 0, 0)`,
  s.workspace.id, requestedBy, JSON.stringify(walkCommand), commandHash(walkCommand), status, now() + 3600).lastInsertRowid);

const walkGroup = (s: S, n: number) => Number(run(s.t.db, 'INSERT INTO groups (workspace_id, name, created_at) VALUES (?, ?, 0)', s.workspace.id, `walk-group-${n}`).lastInsertRowid);

const walkInvite = (s: S, n: number) => Number(run(s.t.db,
  "INSERT INTO invites (workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, 'USER', ?, ?, 0, ?)",
  s.workspace.id, `walk-invite-${n}@example.com`, hashToken(`walk-invite-${n}`), s.user.id, now() + 3600).lastInsertRowid);

// DND audits once per workspace the person is in; the walk's createWorkspace fixture adds more.
const soloWorkspace = (s: S, path: string) => {
  run(s.t.db, 'UPDATE workspace_users SET removed = 1 WHERE user_id = ? AND workspace_id != ?', s.user.id, s.workspace.id);
  return path;
};

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// Twist sync fixtures: a fake Twist built like syncPair (a second app with compat on, reached through
// routeFetch) and a configured sync row. The key is set here, as requestEmailChange turns on the
// mailer; the sync routes read it on each call.
const WALK_KEY = 'walk-secret-key';
const twists = new WeakSet<S>();
const walkSync = (s: S) => {
  const ws = s.workspace.id;
  // The walk's acceptInvite fixture leaves the walker a plain member.
  run(s.t.db, "UPDATE workspace_users SET role = 'ADMIN' WHERE workspace_id = ? AND user_id = ?", ws, s.user.id);
  if (twists.has(s)) return ws;
  twists.add(s);
  s.t.config.secretKey = WALK_KEY;
  const twist = makeTestApp({ twistCompat: true });
  const owner = tx(twist.db, () => insertUser(twist.db, { email: 'twist-walk@example.com', name: 'Twist Walk', passwordHash: null }));
  const remote = createWorkspace(twist.db, 'Twist', owner);
  const token = createSession(twist.db, owner, 'walk', 3600);
  tx(s.t.db, () => {
    ensureSyncRow(s.t.db, ws);
    putMap(s.t.db, ws, 'workspace', remote, ws);
    updateSync(s.t.db, ws, {
      twist_workspace_id: remote, api_base: `http://${FAKE_HOST}/api/v3/`, oauth_base: `http://${FAKE_HOST}`, sync_twist_user_id: owner,
      sync_token_enc: seal({ secretKey: WALK_KEY }, token, twistTokenAad(ws)),
      client_id: 'walk-client', client_secret_enc: seal({ secretKey: WALK_KEY }, 'walk-client-secret', twistClientSecretAad(ws)),
    });
  });
  const engine = twistSync(s.t.deps);
  engine.options.fetch = routeFetch({ [FAKE_HOST]: twist.app });
  const cleanup = s.t.cleanup;
  s.t.cleanup = () => {
    void engine.stop();
    twist.cleanup();
    cleanup();
  };
  return ws;
};
const syncOn = (s: S) => {
  const ws = walkSync(s);
  updateSync(s.t.db, ws, { enabled: 1, hooks_subscribed: 0, hooks_url: null });
  return `/workspaces/${ws}/sync/twist`;
};
const pausedMapping = (s: S, kind: string, sourceId: number, localId: number, reason: string) => run(s.t.db,
  "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin, suspended, suspended_at) VALUES ('twist', ?, ?, ?, ?, 0, 'twist', ?, 0)",
  walkSync(s), kind, sourceId, localId, reason);

// Job fixtures: the walker is made an admin again (acceptInvite leaves them a member), and the Twist
// calls are stubbed so an import job fails at once without touching the network.
const walkAdmin = (s: Setup) => {
  run(s.t.db, "UPDATE workspace_users SET role = 'ADMIN' WHERE workspace_id = ? AND user_id = ?", s.workspace.id, s.user.id);
  run(s.t.db, 'UPDATE twist_sync SET enabled = 0 WHERE workspace_id = ?', s.workspace.id);
  importRuntime.exportWorkspace = (async () => {
    throw new Error('walk stub');
  }) as unknown as typeof importRuntime.exportWorkspace;
  importRuntime.exportConversations = importRuntime.exportWorkspace as unknown as typeof importRuntime.exportConversations;
};
// A workspace of its own, so its Twist mapping never meets the sync fixtures' one.
const dmWorkspaces = new WeakMap<Setup, number>();
const walkTwistUser = (s: Setup, n: number) => {
  walkAdmin(s);
  let ws = dmWorkspaces.get(s);
  if (!ws) dmWorkspaces.set(s, (ws = tx(s.t.db, () => createWorkspace(s.t.db, 'DM walk', s.user.id))));
  const map = (kind: string, sourceId: number, localId: number) => run(s.t.db,
    "INSERT OR IGNORE INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin) VALUES ('twist', ?, ?, ?, ?, 0, 'twist')",
    ws, kind, sourceId, localId);
  map('workspace', 90_000, ws);
  map('user', 91_000 + n, s.user.id);
  importRuntime.twistIdentity = (async () => ({ workspaceId: 90_000, userId: 91_000 + n, email: '' })) as typeof importRuntime.twistIdentity;
};

// Email-in is off unless configured, so a fixture turns it on for the shared test config first.
// GitHub and Notion answer through the fake transport; the connection is written straight to the table.
const connected = (s: S, provider: 'github' | 'notion') => {
  fakeProviders(s.t.deps);
  saveConnection(s.t.db, { workspaceId: s.workspace.id, provider, token: provider === 'github' ? GH_TOKEN : NOTION_TOKEN, account: 'walk', userId: s.user.id });
};
const notionChannel = (s: S) => {
  connected(s, 'notion');
  run(s.t.db, `INSERT OR REPLACE INTO channel_notion_destinations (channel_id, workspace_id, kind, target_id, title, set_at) VALUES (?, ?, 'page', ?, 'Walk', 0)`,
    s.channelId, s.workspace.id, PAGE_ID);
};
const emailInPath = (kind: 'threads' | 'channels' | 'conversations', action: string) => (s: S) => {
  Object.assign(s.t.config, { inboundEmailDomain: 'in.example.com', inboundEmailSecret: 'audit-walk-inbound-value-0000' });
  const id = kind === 'threads' ? freshThread(s) : kind === 'channels' ? s.channelId : dm(s).conv;
  return { path: `/${kind}/${id}/email-address${action}` };
};
const fixtures: Record<string, Fixture> = {
  createExportJob: (s) => {
    walkAdmin(s);
    run(s.t.db, "UPDATE jobs SET status = 'done' WHERE kind = 'export'");
    return { path: `/workspaces/${s.workspace.id}/exports` };
  },
  cancelJob: (s) => {
    const id = tx(s.t.db, () => insertJob(s.t.db, { kind: 'export', workspaceId: s.workspace.id, userId: s.user.id }));
    return { path: `/jobs/${id}/cancel` };
  },
  startTwistImport: (s) => {
    walkAdmin(s);
    run(s.t.db, "UPDATE jobs SET status = 'failed' WHERE kind = 'import.twist'");
    return { path: `/workspaces/${s.workspace.id}/import/twist`, body: { token: 'walk-token' } };
  },
  startTwistConversationsImport: (s, n) => {
    walkTwistUser(s, n);
    run(s.t.db, "UPDATE jobs SET status = 'failed' WHERE kind = 'import.twist_conversations'");
    return { path: '/me/import/twist-conversations', body: { token: 'walk-token' } };
  },
  createThread: (s, n) => ({ path: `/channels/${s.channelId}/threads`, body: { title: `walk-${n}`, content: 'x' } }),
  updateThread: (s, n) => ({ path: `/threads/${freshThread(s)}`, body: { title: `renamed-${n}` } }),
  deleteThread: (s) => ({ path: `/threads/${freshThread(s)}` }),
  pinThread: threadPath('pin'),
  unpinThread: threadPath('unpin'),
  closeThread: threadPath('close'),
  reopenThread: threadPath('reopen'),
  starThread: threadPath('star'),
  unstarThread: threadPath('unstar'),
  saveItem: (s) => ({ path: `/saved-items/comment/${freshComment(s)}`, body: { remindAt: now() + 3600 } }),
  unsaveItem: (s) => ({ path: `/saved-items/thread/${freshThread(s)}` }),
  markThreadDone: threadPath('done'),
  markThreadUndone: threadPath('undone'),
  markThreadRead: threadPath('read'),
  markThreadUnread: threadPath('unread'),
  muteThread: (s) => ({ path: `/threads/${freshThread(s)}/mute`, body: { until: null } }),
  moveThread: (s, n) => ({ path: `/threads/${freshThread(s)}/move`, body: { channelId: spareChannel(s, n) } }),
  createComment: (s) => ({ path: `/threads/${freshThread(s)}/comments`, body: { content: 'c' } }),
  updateComment: (s) => ({ path: `/comments/${freshComment(s)}`, body: { content: 'edited' } }),
  deleteComment: (s) => ({ path: `/comments/${freshComment(s)}` }),
  removeCommentLinkPreview: (s) => ({ path: `/comments/${withPreview(s, 'comments', freshComment(s), false)}/link-preview` }),
  restoreCommentLinkPreview: (s) => ({ path: `/comments/${withPreview(s, 'comments', freshComment(s), true)}/link-preview` }),
  removeThreadLinkPreview: (s) => ({ path: `/threads/${withPreview(s, 'threads', freshThread(s), false)}/link-preview` }),
  restoreThreadLinkPreview: (s) => ({ path: `/threads/${withPreview(s, 'threads', freshThread(s), true)}/link-preview` }),
  addReaction: (s) => ({ path: '/reactions', body: { targetType: 'thread', targetId: freshThread(s), emoji: '👍' } }),
  removeReaction: (s) => ({ path: '/reactions', body: { targetType: 'thread', targetId: freshThread(s), emoji: '👍' } }),
  createCredential: (_s, n) => ({ path: '/me/credentials', body: { name: `walk-${n}`, scopes: ['threads:read'] } }),
  rotateCredential: (s) => ({ path: `/me/credentials/${ownPat(s)}/rotate`, body: {} }),
  revokeCredential: (s) => ({ path: `/me/credentials/${ownPat(s)}` }),
  reauthenticate: () => ({ path: '/me/reauth', body: { password: 'correct horse' } }),
  createWebhookEndpoint: (s) => ({ path: `/workspaces/${s.workspace.id}/webhook-endpoints`, body: { url: 'https://93.184.215.14/hook', types: ['thread.created'] } }),
  rotateWebhookSecret: (s) => ({ path: `/webhook-endpoints/${ownEndpoint(s)}/rotate-secret`, body: {} }),
  testWebhookEndpoint: (s) => ({ path: `/webhook-endpoints/${ownEndpoint(s)}/test`, body: {} }),
  deleteWebhookEndpoint: (s) => ({ path: `/webhook-endpoints/${ownEndpoint(s)}` }),
  createWorkspaceWebhookEndpoint: (s) => ({
    path: `/workspaces/${s.workspace.id}/admin/webhook-endpoints`, body: { url: 'https://93.184.215.14/hook', types: ['thread.created'], channelIds: [s.channelId] },
  }),
  rotateWorkspaceWebhookSecret: (s) => ({ path: `/admin/webhook-endpoints/${workspaceEndpoint(s)}/rotate-secret`, body: {} }),
  testWorkspaceWebhookEndpoint: (s) => ({ path: `/admin/webhook-endpoints/${workspaceEndpoint(s)}/test`, body: {} }),
  deleteWorkspaceWebhookEndpoint: (s) => ({ path: `/admin/webhook-endpoints/${workspaceEndpoint(s)}` }),
  redeliverWebhookDelivery: (s) => ({ path: `/deliveries/${finishedDelivery(s)}/redeliver`, body: {} }),
  testCreateNote: (_s, n) => ({ path: '/test/notes', body: { key: `walk-${n}`, value: 'v' } }),
  testSessionOnly: () => ({ path: '/test/secret', body: {} }),
  testChannelNote: (s) => ({ path: `/test/channels/${s.channelId}/notes`, body: { value: 'v' } }),
  createAgent: (s, n) => ({ path: `/workspaces/${s.workspace.id}/agents`, body: { name: `Walk Bot ${n}` } }),
  updateAgent: (s, n) => ({ path: `/agents/${walkAgent(s, n)}`, body: { description: 'walked' } }),
  createAgentCredential: (s, n) => ({ path: `/agents/${walkAgent(s, n)}/credentials`, body: { name: 'walk', scopes: ['threads:read'] } }),
  rotateAgentCredential: (s, n) => {
    const agent = walkAgent(s, n);
    return { path: `/agents/${agent}/credentials/${walkKey(s, agent)}/rotate`, body: {} };
  },
  revokeAgentCredential: (s, n) => {
    const agent = walkAgent(s, n);
    return { path: `/agents/${agent}/credentials/${walkKey(s, agent)}` };
  },
  updateAgentSettings: (s) => ({ path: `/workspaces/${s.workspace.id}/agent-settings`, body: { membersCanCreateAgents: true } }),
  createOAuthApp: (s, n) => ({ path: `/workspaces/${s.workspace.id}/apps`, body: { name: `walk-${n}`, redirectUris: ['https://walk.example/cb'] } }),
  createOAuthAppSecret: (s, n) => {
    run(s.t.db, "INSERT INTO oauth_clients (client_id, kind, workspace_id, name, redirect_uris, created_at) VALUES (?, 'registered', ?, 'Walk', '[]', 0)",
      `walk-secret-${n}`, s.workspace.id);
    return { path: `/workspaces/${s.workspace.id}/apps/${one<{ id: number }>(s.t.db, 'SELECT id FROM oauth_clients WHERE client_id = ?', `walk-secret-${n}`)!.id}/secret` };
  },
  revokeConnectedApp: (s, n) => {
    run(s.t.db, "INSERT INTO oauth_clients (client_id, kind, workspace_id, name, redirect_uris, created_at) VALUES (?, 'registered', ?, 'Walk', '[]', 0)",
      `walk-connected-${n}`, s.workspace.id);
    const client = one<{ id: number }>(s.t.db, 'SELECT id FROM oauth_clients WHERE client_id = ?', `walk-connected-${n}`)!.id;
    run(s.t.db, "INSERT INTO oauth_grants (client_id, workspace_id, user_id, actor, scopes, resource, created_at) VALUES (?, ?, ?, ?, 'threads:read', 'api', 0)",
      client, s.workspace.id, s.user.id, s.user.id);
    return { path: `/me/apps/${one<{ id: number }>(s.t.db, 'SELECT max(id) AS id FROM oauth_grants')!.id}` };
  },
  decideOAuthAuthorization: (s, n) => {
    run(s.t.db, "INSERT INTO oauth_clients (client_id, kind, workspace_id, name, redirect_uris, created_at) VALUES (?, 'registered', ?, 'Walk', ?, 0)",
      `walk-client-${n}`, s.workspace.id, JSON.stringify(['https://walk.example/cb']));
    const request = new URLSearchParams({ response_type: 'code', client_id: `walk-client-${n}`, redirect_uri: 'https://walk.example/cb',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', scope: 'threads:read' });
    return { path: '/oauth/authorization', body: { request: request.toString(), approve: true, workspaceId: s.workspace.id } };
  },
  createConversation: (s, n) => ({ path: `/workspaces/${s.workspace.id}/conversations`, body: { userIds: [dm(s).peer], title: `walk-${n}` } }),
  updateConversation: (s, n) => ({ path: `/conversations/${dm(s).conv}`, body: { title: `walk-${n}` } }),
  addConversationUsers: (s) => ({ path: `/conversations/${dm(s).conv}/users`, body: { userIds: [person(s, 'added')] } }),
  removeConversationUser: (s) => ({ path: `/conversations/${dm(s).conv}/users/${member(s)}` }),
  archiveConversation: (s) => ({ path: `/conversations/${dm(s).conv}/archive` }),
  unarchiveConversation: (s) => ({ path: `/conversations/${dm(s).conv}/unarchive` }),
  markConversationRead: (s) => ({ path: `/conversations/${dm(s).conv}/read`, body: {} }),
  markConversationUnread: (s) => ({ path: `/conversations/${dm(s).conv}/unread`, body: {} }),
  markAllConversationsRead: (s) => ({ path: `/workspaces/${s.workspace.id}/conversations/mark-all-read` }),
  muteConversation: (s) => ({ path: `/conversations/${dm(s).conv}/mute`, body: { until: null } }),
  createMessage: (s, n) => ({ path: `/conversations/${dm(s).conv}/messages`, body: { content: `walk-${n}` } }),
  updateMessage: (s, n) => ({ path: `/messages/${message(s)}`, body: { content: `edited-${n}` } }),
  deleteMessage: (s) => ({ path: `/messages/${message(s)}` }),
  removeMessageLinkPreview: (s) => ({ path: `/messages/${withPreview(s, 'conversation_messages', message(s), false)}/link-preview` }),
  restoreMessageLinkPreview: (s) => ({ path: `/messages/${withPreview(s, 'conversation_messages', message(s), true)}/link-preview` }),
  markAllInboxRead: (s) => ({ path: `/workspaces/${s.workspace.id}/inbox/mark-all-read` }),
  markAllInboxDone: (s) => ({ path: `/workspaces/${s.workspace.id}/inbox/mark-all-done` }),
  markChannelRead: (s) => ({ path: `/channels/${s.channelId}/mark-all-read` }),
  claimRun: (s, n) => ({ path: `/runs/${walkRun(s, n, 'pending')}/claim`, body: {} }),
  reportRunProgress: (s, n) => ({ path: `/runs/${walkRun(s, n, 'working')}/progress`, body: { generation: 1, statusText: 'walking' } }),
  finishRun: (s, n) => ({ path: `/runs/${walkRun(s, n, 'working')}/finish`, body: { generation: 1, status: 'completed' } }),
  stopRun: (s, n) => ({ path: `/runs/${walkRun(s, n, 'working')}/cancel`, body: {} }),
  acknowledgeRunCancel: (s, n) => ({ path: `/runs/${walkRun(s, n, 'stopping')}/cancelled`, body: { generation: 1 } }),
  createInteraction: (s, n) => ({ path: '/interactions', body: { targetType: 'comment', targetId: buttonPost(s, walkAgent(s, 9000 + n)), targetVersion: 1, actionId: 'go' } }),
  respondToInteraction: (s) => ({ path: `/interactions/${walkInteraction(s)}/respond`, body: { status: 'done' } }),
  updateWorkspaceBudget: (s) => ({ path: `/workspaces/${s.workspace.id}/budget`, body: { daily: { units: 1000 } } }),
  createApproval: (s, n) => ({ path: `/workspaces/${s.workspace.id}/approvals`, body: { title: `walk-${n}`, command: { n } } }),
  decideApproval: (s) => ({ path: `/approvals/${walkApproval(s, 'pending', person(s, 'requester'))}/decision`, body: { decision: 'deny', commandHash: commandHash(walkCommand) } }),
  claimApproval: (s) => ({ path: `/approvals/${walkApproval(s, 'approved', s.user.id)}/claim`, body: {} }),
  reportApprovalResult: (s) => ({ path: `/approvals/${walkApproval(s, 'executing', s.user.id)}/result`, body: { status: 'executed' } }),
  cancelApproval: (s) => ({ path: `/approvals/${walkApproval(s, 'pending', s.user.id)}/cancel`, body: {} }),
  createApprovalPolicy: (s, n) => ({ path: `/workspaces/${s.workspace.id}/approval-policies`, body: { channelId: spareChannel(s, n) } }),
  deleteApprovalPolicy: (s, n) => {
    const id = Number(run(s.t.db, 'INSERT INTO approval_policies (workspace_id, channel_id, created_at) VALUES (?, ?, 0)', s.workspace.id, spareChannel(s, 5000 + n)).lastInsertRowid);
    return { path: `/approval-policies/${id}` };
  },
  joinChannel: (s, n) => ({ path: `/channels/${spareChannel(s, 6000 + n)}/join` }),
  leaveChannel: (s, n) => ({ path: `/channels/${spareChannel(s, 7000 + n)}/leave` }),
  muteChannel: (s) => ({ path: `/channels/${s.channelId}/mute`, body: { until: null } }),
  setChannelAutoRead: (s) => ({ path: `/channels/${s.channelId}/auto-read`, body: { enabled: true } }),
  setChannelNotify: (s) => ({ path: `/channels/${s.channelId}/notify`, body: { level: 'all' } }),
  snooze: () => ({ path: '/me/snooze', body: { until: now() + 3600 } }),
  clearSnooze: () => ({ path: '/me/snooze' }),
  setAway: () => ({ path: '/me/away', body: { type: 'vacation' } }),
  clearAway: () => ({ path: '/me/away' }),
  bulkMoveThreads: (s, n) => ({ path: '/threads/bulk-move', body: { threadIds: [freshThread(s), freshThread(s)], channelId: spareChannel(s, 8000 + n) } }),
  createChannel: (s, n) => ({ path: `/workspaces/${s.workspace.id}/channels`, body: { name: `walk-new-${n}` } }),
  updateChannel: (s, n) => ({ path: `/channels/${spareChannel(s, 9000 + n)}`, body: { description: 'walked' } }),
  archiveChannel: (s, n) => ({ path: `/channels/${spareChannel(s, 9100 + n)}/archive` }),
  unarchiveChannel: (s, n) => ({ path: `/channels/${spareChannel(s, 9200 + n)}/unarchive` }),
  deleteChannel: (s, n) => ({ path: `/channels/${spareChannel(s, 9300 + n)}` }),
  favoriteChannel: (s) => ({ path: `/channels/${s.channelId}/favorite` }),
  unfavoriteChannel: (s) => ({ path: `/channels/${s.channelId}/unfavorite` }),
  connectIntegration: (s) => {
    fakeProviders(s.t.deps);
    return { path: `/workspaces/${s.workspace.id}/integrations/github`, body: { token: GH_TOKEN } };
  },
  disconnectIntegration: (s) => {
    connected(s, 'notion');
    return { path: `/workspaces/${s.workspace.id}/integrations/notion` };
  },
  addWordpressOrgPlugin: (s, n) => {
    fakeWordpressOrg('93.184.215.14').add(`walk-${n}`, 'Walk');
    return { path: `/workspaces/${s.workspace.id}/integrations/wordpress-org/plugins`, body: { plugin: `walk-${n}`, channelId: s.channelId } };
  },
  updateWordpressOrgPlugin: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/wordpress-org/plugins/${walkPlugin(s, n)}`, body: { paused: true } }),
  removeWordpressOrgPlugin: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/wordpress-org/plugins/${walkPlugin(s, n)}` }),
  addPrivateSite: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/private-sites`, body: { name: 'Walk', origin: `https://walk-${n}.example.com`, token: 'made.up.token.for.walk' } }),
  removePrivateSite: (s, n) => {
    const site = savePrivateSite(s.t.db, { workspaceId: s.workspace.id, name: 'Walk', origin: `https://walked-${n}.example.com`, token: 'made.up.token.for.walk', userId: s.user.id });
    return { path: `/workspaces/${s.workspace.id}/integrations/private-sites/${site.id}` };
  },
  addGithubEventRepo: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/github-events/repos`, body: { repo: `acme/walk-${n}`, channelId: s.channelId } }),
  updateGithubEventRepo: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/github-events/repos/${walkRepo(s, n)}`, body: { paused: true } }),
  replaceGithubEventSecret: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/github-events/repos/${walkRepo(s, n)}/secret` }),
  removeGithubEventRepo: (s, n) => ({ path: `/workspaces/${s.workspace.id}/integrations/github-events/repos/${walkRepo(s, n)}` }),
  createThreadGithubIssue: (s) => {
    connected(s, 'github');
    return { path: `/threads/${freshThread(s)}/github-issues`, body: { repo: 'acme/web', title: 'walk' } };
  },
  setChannelNotionDestination: (s) => {
    connected(s, 'notion');
    return { path: `/channels/${s.channelId}/notion-destination`, body: { kind: 'page', id: PAGE_ID } };
  },
  clearChannelNotionDestination: (s) => ({ path: `/channels/${s.channelId}/notion-destination` }),
  saveThreadToNotion: (s) => {
    notionChannel(s);
    return { path: `/threads/${freshThread(s)}/notion` };
  },
  getThreadEmailAddress: emailInPath('threads', ''),
  resetThreadEmailAddress: emailInPath('threads', '/reset'),
  getChannelEmailAddress: emailInPath('channels', ''),
  resetChannelEmailAddress: emailInPath('channels', '/reset'),
  getConversationEmailAddress: emailInPath('conversations', ''),
  resetConversationEmailAddress: emailInPath('conversations', '/reset'),
  setChannelMembers: (s, n) => ({ path: `/channels/${spareChannel(s, 9400 + n)}/members`, body: { userIds: [s.user.id] } }),
  createWorkspace: (_s, n) => ({ path: '/workspaces', body: { name: `walk-${n}` } }),
  updateWorkspace: (s) => ({ path: `/workspaces/${s.workspace.id}`, body: { name: 'Walked' } }),
  updateWorkspaceUserRole: (s) => {
    const id = person(s, 'role');
    const general = one<{ id: number }>(s.t.db, 'SELECT id FROM channels WHERE workspace_id = ? LIMIT 1', s.workspace.id)!.id;
    run(s.t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', general, id);
    return { path: `/workspaces/${s.workspace.id}/users/${id}`, body: { role: 'GUEST' } };
  },
  removeGuestFromChannels: (s) => {
    const id = person(s, 'guest');
    run(s.t.db, "UPDATE workspace_users SET role = 'GUEST' WHERE user_id = ?", id);
    return { path: `/workspaces/${s.workspace.id}/users/${id}/channels` };
  },
  removeWorkspaceUser: (s) => ({ path: `/workspaces/${s.workspace.id}/users/${person(s, 'leaver')}` }),
  createGroup: (s, n) => ({ path: `/workspaces/${s.workspace.id}/groups`, body: { name: `walk-${n}` } }),
  updateGroup: (s, n) => ({ path: `/groups/${walkGroup(s, n)}`, body: { description: 'walked' } }),
  deleteGroup: (s, n) => ({ path: `/groups/${walkGroup(s, n)}` }),
  setGroupMembers: (s, n) => ({ path: `/groups/${walkGroup(s, n)}/members`, body: { userIds: [s.user.id] } }),
  createInvite: (s, n) => ({ path: `/workspaces/${s.workspace.id}/invites`, body: { email: `walk-${n}@example.com` } }),
  resendInvite: (s, n) => {
    run(s.t.db, "UPDATE workspace_users SET role = 'ADMIN' WHERE workspace_id = ? AND user_id = ?", s.workspace.id, s.user.id);
    return { path: `/invites/${walkInvite(s, n)}/resend` };
  },
  deleteInvite: (s, n) => ({ path: `/invites/${walkInvite(s, n)}` }),
  acceptInvite: (s, n) => {
    run(s.t.db, "INSERT INTO invites (workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, 'USER', ?, ?, 0, ?)",
      s.workspace.id, s.user.email, hashToken(`walk-accept-${n}`), s.user.id, now() + 3600);
    return { path: `/invites/walk-accept-${n}/accept`, body: {} };
  },
  createPushSubscription: (_s, n) => ({ path: '/push/subscriptions', body: { endpoint: `https://fcm.googleapis.com/fcm/send/walk-${n}`, keys: { p256dh: 'BBBBBBBBBBBB', auth: 'AAAAAAAAAAAA' } } }),
  registerPushDevice: (_s, n) => ({ path: '/push/devices', body: { platform: 'ios', token: n.toString(16).padStart(64, 'a') } }),
  deletePushSubscription: (s) => {
    const id = Number(run(s.t.db, "INSERT INTO push_subscriptions (user_id, kind, endpoint, keys, created_at) VALUES (?, 'relay', ?, '{}', 0)", s.user.id, `walk-${randomBytes(4).toString('hex')}`).lastInsertRowid);
    return { path: `/push/subscriptions/${id}` };
  },
  createShortcut: (s, n) => ({ path: `/workspaces/${s.workspace.id}/shortcuts`, body: { keys: `${String.fromCharCode(97 + (n % 26))} ${String.fromCharCode(97 + (Math.floor(n / 26) % 26))}`, kind: 'place', target: { place: 'saved' } } }),
  updateShortcut: (s, n) => ({ path: `/shortcuts/${walkShortcut(s, n)}`, body: { label: `walk ${n}` } }),
  deleteShortcut: (s, n) => ({ path: `/shortcuts/${walkShortcut(s, n)}` }),
  createScheduledPost: (s, n) => ({ path: `/workspaces/${s.workspace.id}/scheduled-posts`, body: { kind: 'comment', threadId: freshThread(s), content: `walk ${n}`, sendAt: now() + 3600 } }),
  updateScheduledPost: (s, n) => ({ path: `/scheduled-posts/${walkScheduled(s)}`, body: { content: `walk ${n}` } }),
  deleteScheduledPost: (s) => ({ path: `/scheduled-posts/${walkScheduled(s)}` }),
  votePoll: (s) => {
    const p = walkPoll(s);
    return { path: `/polls/${p.id}/votes`, body: { optionIds: [p.o] } };
  },
  closePoll: (s) => ({ path: `/polls/${walkPoll(s).id}/close` }),
  sendScheduledPostNow: (s) => ({ path: `/scheduled-posts/${walkScheduled(s)}/send` }),
  createThreadTemplate: (s, n) => ({ path: `/channels/${s.channelId}/templates`, body: { name: `new-walk-${n}`, title: 'Walk {date}' } }),
  updateThreadTemplate: (s, n) => ({ path: `/templates/${walkTemplate(s, n)}`, body: { content: `walk ${n}` } }),
  deleteThreadTemplate: (s, n) => ({ path: `/templates/${walkTemplate(s, n)}` }),
  postThreadFromTemplate: (s, n) => ({ path: `/templates/${walkTemplate(s, n)}/threads` }),
  createRecurringThread: (s, n) => ({ path: `/channels/${s.channelId}/recurring-threads`,
    body: { title: `Walk ${n}`, rule: { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' }, startsAt: now() + 86400 } }),
  updateRecurringThread: (s, n) => ({ path: `/recurring-threads/${walkRecurring(s)}`, body: { title: `Walk ${n}` } }),
  postRecurringThreadNow: (s) => ({ path: `/recurring-threads/${walkRecurring(s)}/post` }),
  deleteRecurringThread: (s) => ({ path: `/recurring-threads/${walkRecurring(s)}` }),
  createFollowUp: (s) => ({ path: '/follow-ups', body: { targetType: 'thread', targetId: freshThread(s), assigneeId: s.user.id } }),
  updateFollowUp: (s) => ({ path: `/follow-ups/${walkFollowUp(s)}`, body: { state: 'done' } }),
  deleteFollowUp: (s) => ({ path: `/follow-ups/${walkFollowUp(s)}` }),
  updateMe: () => ({ path: '/me', body: { profession: 'walker' } }),
  updateNotificationSettings: (s) => ({ path: `/workspaces/${s.workspace.id}/notification-settings`, body: { mobile: 'directMentions', mobileDelay: 5 } }),
  blockUser: (s) => ({ path: `/me/blocks/${person(s, 'blockee')}` }),
  unblockUser: (s) => {
    const id = person(s, 'blockee');
    run(s.t.db, 'INSERT INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, 0)', s.user.id, id);
    return { path: `/me/blocks/${id}` };
  },
  createReport: (s) => ({ path: '/reports', body: { targetType: 'user', targetId: person(s, 'reported'), reason: 'spam' } }),
  resolveReport: (s) => {
    const id = Number(run(s.t.db, "INSERT INTO content_reports (workspace_id, reporter_id, target_type, target_id, reason, created_at) VALUES (?, ?, 'user', ?, 'spam', 0)",
      s.workspace.id, s.user.id, person(s, 'reported')).lastInsertRowid);
    return { path: `/workspaces/${s.workspace.id}/reports/${id}/resolve` };
  },
  updateInboxSettings: (s) => ({ path: `/workspaces/${s.workspace.id}/inbox-settings`, body: { groupBy: 'priority', quietDays: 7 } }),
  setDoNotDisturb: (s) => ({ path: soloWorkspace(s, '/me/dnd'), body: { daily: { start: '22:00', end: '07:00' }, offDays: [] } }),
  clearDoNotDisturb: (s) => ({ path: soloWorkspace(s, '/me/dnd') }),
  changePassword: () => ({ path: '/me/password', body: { currentPassword: 'correct horse', newPassword: 'correct horse' } }),
  confirmEmailChange: (s, n) => {
    run(s.t.db, 'INSERT INTO email_changes (token_hash, user_id, email, created_at, cancel_token_hash) VALUES (?, ?, ?, ?, ?)',
      hashToken(`walk-confirm-${n}`), s.user.id, `walk-${n}@example.com`, now(), hashToken(`walk-confirm-cancel-${n}`));
    return { path: '/me/email/confirm', body: { token: `walk-confirm-${n}` } };
  },
  cancelEmailChange: (s, n) => {
    run(s.t.db, 'INSERT INTO email_changes (token_hash, user_id, email, created_at, cancel_token_hash) VALUES (?, ?, ?, ?, ?)',
      hashToken(`walk-cancel-confirm-${n}`), s.user.id, `walk-cancel-${n}@example.com`, now(), hashToken(`walk-cancel-${n}`));
    return { path: '/me/email/cancel', body: { token: `walk-cancel-${n}` } };
  },
  resetInviteLink: (s) => {
    run(s.t.db, "UPDATE workspace_users SET role = 'ADMIN' WHERE workspace_id = ? AND user_id = ?", s.workspace.id, s.user.id);
    return { path: `/workspaces/${s.workspace.id}/invite-link/reset` };
  },
  joinByLink: (s, n) => {
    const owner = tx(s.t.db, () => insertUser(s.t.db, { email: `walk-owner-${n}@example.com`, name: 'Walk Owner', passwordHash: null }));
    const other = createWorkspace(s.t.db, `Walk join ${n}`, owner);
    return { path: `/join/${one<{ t: string }>(s.t.db, 'SELECT invite_link_token AS t FROM workspaces WHERE id = ?', other)!.t}/accept` };
  },
  requestJoinByLink: (s, n) => {
    (s.t.deps.mailer as { enabled: boolean }).enabled = true;
    const token = one<{ t: string }>(s.t.db, 'SELECT invite_link_token AS t FROM workspaces WHERE id = ?', s.workspace.id)!.t;
    return { path: `/join/${token}/request`, body: { email: `walk-join-${n}@example.com` } };
  },
  addEmail: (s, n) => {
    (s.t.deps.mailer as { enabled: boolean }).enabled = true;
    return { path: '/me/emails', body: { email: `walk-extra-${n}@example.com`, password: 'correct horse' } };
  },
  confirmAddedEmail: (s, n) => {
    run(s.t.db, 'INSERT INTO email_additions (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken(`walk-add-${n}`), s.user.id, `walk-added-${n}@example.com`, now());
    return { path: '/me/emails/confirm', body: { token: `walk-add-${n}` } };
  },
  deleteEmail: (s, n) => {
    const id = Number(run(s.t.db, 'INSERT INTO user_emails (user_id, email, added_at) VALUES (?, ?, ?)', s.user.id, `walk-del-${n}@example.com`, now()).lastInsertRowid);
    return { path: `/me/emails/${id}` };
  },
  deleteLogin: (s, n) => {
    run(s.t.db, "DELETE FROM user_logins WHERE user_id = ? AND provider = 'google'", s.user.id);
    run(s.t.db, 'INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?)', s.user.id, 'google', `walk-sub-${n}`, s.user.email, now());
    return { path: '/me/logins/google' };
  },
  signOutOtherSessions: () => ({ path: '/me/sessions/sign-out-others' }),
  // Ends the walking account, so the walk runs it last. Someone else is made admin first, or the team would block it.
  deleteAccount: (s) => {
    run(s.t.db, "UPDATE workspace_users SET role = 'ADMIN' WHERE user_id = ? AND workspace_id = ?", person(s, 'successor'), s.workspace.id);
    return { path: '/me/delete', body: { password: 'correct horse' } };
  },
  deleteWorkspace: (s, n) => ({ path: `/workspaces/${createWorkspace(s.t.db, `walk-team-${n}`, s.user.id)}/delete`, body: { password: 'correct horse' } }),
  revokeSession: (s) => {
    const hash = hashToken(createSession(s.t.db, s.user.id, 'walk', 3600));
    return { path: `/me/sessions/${createHash('sha256').update(`session:${hash}`).digest('base64url').slice(0, 22)}` };
  },
  createLegacyToken: (_s, n) => ({ path: '/me/tokens', body: { name: `walk-${n}` } }),
  revokeLegacyToken: (s, n) => {
    const id = Number(run(s.t.db, `INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_by, created_at)
      VALUES ('pat', ?, 'walk', ?, '*', 'api', 1, 'legacy', ?, 0)`, s.user.id, hashToken(`walk-legacy-${n}`), s.user.id).lastInsertRowid);
    return { path: `/me/tokens/${id}` };
  },
  exchangeLegacyToken: (s, n) => {
    const token = `walk-exchange-${n}`;
    run(s.t.db, `INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_by, created_at)
      VALUES ('pat', ?, 'walk', ?, '*', 'api', 1, 'legacy', ?, 0)`, s.user.id, hashToken(token), s.user.id);
    return { path: '/me/tokens/exchange', body: {}, bearer: token };
  },
  uploadFile: (s, n) => {
    const form = new FormData();
    form.append('workspaceId', String(s.workspace.id));
    form.append('file', new Blob([`walk ${n}`], { type: 'text/plain' }), `walk-${n}.txt`);
    return { path: '/files', body: form };
  },
  updateAvatar: () => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from(PIXEL, 'base64')], { type: 'image/png' }), 'avatar.png');
    return { path: '/me/avatar', body: form };
  },
  removeAvatar: () => ({ path: '/me/avatar' }),
  requestEmailChange: (s, n) => {
    // The walk's mailer only records what it would send.
    (s.t.deps.mailer as { enabled: boolean }).enabled = true;
    return { path: '/me/email', body: { email: `walk-move-${n}@example.com`, password: 'correct horse' } };
  },
  bulkUpdateInbox: (s) => ({ path: `/workspaces/${s.workspace.id}/inbox/bulk`, body: { threadIds: [freshThread(s), freshThread(s)], action: 'star' } }),
  updateTwistSync: (s, n) => ({ path: `/workspaces/${walkSync(s)}/sync/twist`, body: { fallbackPrefix: `{name} on walk ${n}:` } }),
  setTwistSyncScope: (s) => ({ path: `/workspaces/${walkSync(s)}/sync/twist/scope`, body: { channelIds: [], dms: false } }),
  enableTwistSync: (s) => ({ path: `/workspaces/${walkSync(s)}/sync/twist/enable` }),
  disableTwistSync: (s) => ({ path: `${syncOn(s)}/disable` }),
  runTwistSync: (s) => ({ path: `${syncOn(s)}/run` }),
  resumeTwistMapping: (s, n) => {
    pausedMapping(s, 'message', 70000 + n, 70000 + n, 'walk');
    return { path: `/workspaces/${s.workspace.id}/sync/twist/mappings/resume`, body: { kind: 'message', localId: 70000 + n } };
  },
  removeMissingTwistThread: (s, n) => {
    const thread = freshThread(s);
    pausedMapping(s, 'thread', 80000 + n, thread, MISSING_THREAD);
    return { path: `/workspaces/${s.workspace.id}/sync/twist/mappings/remove-here`, body: { localId: thread } };
  },
  resolveTwistHold: (s, n) => {
    run(s.t.db, "INSERT INTO twist_holds (workspace_id, kind, local_id, reason, at) VALUES (?, 'conversation', ?, 'walk', 0)", walkSync(s), 90000 + n);
    return { path: `/workspaces/${s.workspace.id}/sync/twist/holds/resolve`, body: { kind: 'conversation', localId: 90000 + n, action: 'local_only' } };
  },
  decideTwistQuarantine: (s, n) => {
    const ws = walkSync(s);
    const outbox = run(s.t.db, "INSERT INTO twist_outbox (workspace_id, kind, local_id, op, status, next_at, created_at) VALUES (?, 'comment', ?, 'create', 'paused', 0, 0)",
      ws, 60000 + n).lastInsertRowid;
    const send = run(s.t.db, `INSERT INTO twist_sends (workspace_id, outbox_id, correlation, kind, local_id, endpoint, container_id, content, status, created_at)
      VALUES (?, ?, ?, 'comment', ?, 'comments/add', 1, 'walk', 'quarantined', 0)`, ws, outbox, `walk-${n}`, 60000 + n).lastInsertRowid;
    return { path: `/workspaces/${ws}/sync/twist/quarantine/${send}`, body: { action: 'drop' } };
  },
  connectTwist: (s) => ({ path: `${syncOn(s)}/connect` }),
  disconnectTwist: (s) => {
    const ws = walkSync(s);
    run(s.t.db, 'INSERT OR REPLACE INTO twist_user_tokens (workspace_id, user_id, twist_user_id, access_token_enc, created_at) VALUES (?, ?, 7, ?, 0)',
      ws, s.user.id, seal({ secretKey: WALK_KEY }, 'walk-access', twistUserTokenAad('access', ws, s.user.id)));
    return { path: `/workspaces/${ws}/sync/twist/me` };
  },
};

test('every mutating registry operation writes exactly one audit row in its own transaction', async () => {
  const s = await setup();
  try {
    // deleteAccount ends the account the walk runs as, so it goes last.
    const mutating = registeredRoutes(s.t.api).filter((e) => e.operation.mutating)
      .sort((a, b) => Number(a.spec.operationId === 'deleteAccount') - Number(b.spec.operationId === 'deleteAccount'));
    assert.ok(mutating.length >= 3, `expected the test operations at least, found ${mutating.length}`);
    const missing = mutating.map((e) => e.spec.operationId).filter((id) => !fixtures[id]);
    assert.deepEqual(missing, [], 'mutating operations without an audit fixture');
    let n = 0;
    for (const entry of mutating) {
      const f = fixtures[entry.spec.operationId]!(s, n++);
      const res = await call(s.t.app, entry.spec.method, `/api/v1${f.path}`, {
        bearer: f.bearer ?? s.session, body: f.body, headers: { 'user-agent': 'audit-walk/1', 'idempotency-key': `key-${n}` },
      });
      assert.ok(res.status >= 200 && res.status < 300, `${entry.spec.operationId} answered ${res.status}: ${res.text}`);
      const rows = rowsFor(s.t.db, res.requestId);
      assert.equal(rows.length, 1, `${entry.spec.operationId} wrote ${rows.length} audit rows`);
      const row = rows[0]!;
      assert.equal(row.operation_id, entry.spec.operationId);
      assert.equal(row.actor_user_id, s.user.id);
      assert.equal(row.actor_kind, 'human');
      assert.equal(row.user_agent, 'audit-walk/1');
      assert.equal(row.idempotency_key, `key-${n}`);
      assert.equal(row.status, 'ok');
    }
    const channelRow = all<AuditRow>(s.t.db, "SELECT * FROM audit_log WHERE operation_id = 'testChannelNote'")[0]!;
    assert.equal(channelRow.workspace_id, s.workspace.id, 'the workspace comes from the target channel');
    assert.equal(channelRow.target_type, 'channel');
    assert.equal(channelRow.target_id, s.channelId);
  } finally {
    s.t.cleanup();
  }
});

test('a forced rollback inside mutate leaves neither the write nor its audit row', async () => {
  const s = await setup();
  try {
    let fail = false;
    s.t.deps.boundary.addCommitHook(() => {
      if (fail) throw new Error('injected');
    });
    const mutating = registeredRoutes(s.t.api).filter((e) => e.operation.mutating);
    const before = (one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM settings') as { n: number }).n;
    const auditBefore = (one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM audit_log') as { n: number }).n;
    fail = true;
    let n = 100;
    for (const entry of mutating) {
      const f = fixtures[entry.spec.operationId]!(s, n++);
      const res = await call(s.t.app, entry.spec.method, `/api/v1${f.path}`, { bearer: f.bearer ?? s.session, body: f.body });
      assert.equal(res.status, 500, entry.spec.operationId);
      assert.equal(rowsFor(s.t.db, res.requestId).length, 0, `${entry.spec.operationId} kept an audit row after rollback`);
    }
    assert.equal((one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM audit_log') as { n: number }).n, auditBefore);
    assert.equal((one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM settings') as { n: number }).n, before, 'the writes rolled back too');
    fail = false;
    const ok = await call(s.t.app, 'POST', '/api/v1/test/notes', { bearer: s.session, body: { key: 'after', value: 'v' } });
    assert.equal(rowsFor(s.t.db, ok.requestId).length, 1, 'the control write is audited');
  } finally {
    s.t.cleanup();
  }
});

test('changed_fields holds field names and keyed hashes, never the values', async () => {
  const s = await setup({ secretKey: randomBytes(32).toString('base64') });
  try {
    const requestId = 'req_changed_fields_test';
    s.t.deps.boundary.mutate({
      operation: { operationId: 'testChange', method: 'PATCH', scopes: [], sessionOnly: false, mutating: true },
      credential: null, user: null, target: { type: 'user', id: s.user.id, workspaceId: s.workspace.id }, delegation: null, requestId,
    }, () => noteAudit(requestId, { changes: { email: ['old@example.com', 'new@example.com'], name: [null, 'Ada'] } }));
    const row = rowsFor(s.t.db, requestId)[0]!;
    assert.ok(row, 'the mutation wrote an audit row');
    assert.ok(!row.changed_fields!.includes('example.com'), 'no plaintext value');
    assert.ok(!row.changed_fields!.includes('Ada'), 'no plaintext value');
    const fields = JSON.parse(row.changed_fields!) as { field: string; old: string | null; new: string | null }[];
    assert.deepEqual(fields.map((f) => f.field), ['email', 'name']);
    const email = fields[0]!;
    assert.equal(email.old, auditHash(s.t.db, 'old@example.com'));
    assert.equal(email.new, auditHash(s.t.db, 'new@example.com'));
    assert.notEqual(email.old, email.new);
    assert.equal(fields[1]!.old, null);
    const unkeyed = (v: string) => [createHash('sha256').update(v).digest('hex'), createHash('sha256').update(v).digest('base64url'),
      createHash('sha256').update(JSON.stringify(v)).digest('hex'), createHash('sha256').update(JSON.stringify(v)).digest('base64url')];
    for (const h of unkeyed('old@example.com')) assert.ok(!email.old!.includes(h), 'the hash is keyed, not a bare sha256');
    assert.ok(!email.old!.includes(createHmac('sha256', '').update('old@example.com').digest('base64url')), 'the key is not empty');
    const stored = getSetting(s.t.db, 'audit_hmac_key');
    assert.ok(stored?.startsWith('v2:'), 'the audit key is sealed with the server secret key');
    assert.equal(email.old, auditHash(s.t.db, 'old@example.com'), 'hashes are stable');
  } finally {
    s.t.cleanup();
  }
});

test('the audit log is append-only: updates are refused', async () => {
  const s = await setup();
  try {
    const res = await call(s.t.app, 'POST', '/api/v1/test/notes', { bearer: s.session, body: { key: 'k', value: 'v' } });
    assert.equal(rowsFor(s.t.db, res.requestId).length, 1);
    assert.throws(() => run(s.t.db, "UPDATE audit_log SET operation_id = 'forged'"), /append-only/);
  } finally {
    s.t.cleanup();
  }
});

test('the prune removes only rows past retention, in capped batches', async () => {
  const s = await setup();
  const day = 86400;
  const T = Math.floor(Date.now() / 1000);
  try {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const at = async (when: number, key: string) => {
      mock.timers.setTime(when * 1000);
      const res = await call(s.t.app, 'POST', '/api/v1/test/notes', { bearer: s.session, body: { key, value: 'v' } });
      assert.equal(res.status, 201);
    };
    await at(T - 400 * day, 'a');
    await at(T - 366 * day, 'b');
    await at(T - 365 * day, 'c');
    await at(T - 10 * day, 'd');
    await at(T, 'e');
    const ages = () => all<{ at: number }>(s.t.db, "SELECT at FROM audit_log WHERE operation_id = 'testCreateNote' ORDER BY at").map((r) => (T - r.at) / day);
    assert.deepEqual(ages(), [400, 366, 365, 10, 0]);
    mock.timers.setTime(T * 1000);
    assert.equal(pruneAudit(s.t.db, { batchSize: 1, maxBatches: 1 }), 1, 'one capped batch removes one row');
    assert.deepEqual(ages(), [366, 365, 10, 0]);
    assert.equal(pruneAudit(s.t.db), 1);
    assert.deepEqual(ages(), [365, 10, 0], 'a row exactly at the retention edge stays');
    run(s.t.db, "INSERT OR REPLACE INTO settings (key, value) VALUES ('audit_retention_days', '7')");
    assert.equal(pruneAudit(s.t.db), 2, 'retention follows the setting');
    assert.deepEqual(ages(), [0]);
  } finally {
    mock.timers.reset();
    s.t.cleanup();
  }
});
