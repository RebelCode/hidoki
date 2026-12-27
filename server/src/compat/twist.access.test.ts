import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential, SCOPES } from '../auth/credentials.ts';
import { all, now, one, run } from '../db/db.ts';
import type { StripeClient } from '../billing/stripe.ts';
import { configureWebhooks } from '../services/webhook-delivery.ts';
import { makeTestApp } from '../testing.ts';
import { seed } from './twist.testkit.ts';

// Every Twist-compatible route, against what a token may do: without the scope it's refused, fenced
// into another channel it neither shows nor changes anything, and a read-only workspace takes no posts.

const billing = { secretKey: 'sk_test_x', webhookSecret: 'whsec_test', priceId: 'price_seat', trialDays: 14, graceDays: 7 };
const noStripe = new Proxy({}, { get: () => async () => { throw new Error('Stripe is off in this test'); } }) as StripeClient;

type Ids = { ws: number; ada: number; bob: number; room: number; other: number; thread: number; comment: number; conversation: number; message: number; hook: string };
type Route = {
  path: string;
  form?: (i: Ids) => Record<string, string | number>;
  // Taking any one of these away refuses the call.
  scopes?: string[];
  // 'refused': names something outside the fence. 'empty': a list that leaves it out. 'own': nothing of a channel's.
  fence?: 'refused' | 'empty' | 'own';
  // What a full token gets (200 unless said), and whether a read-only workspace still takes it.
  full?: number;
  writes?: 'guarded' | 'personal';
};

const byId = (key: keyof Ids) => (i: Ids) => ({ id: i[key] });
const inWs = (i: Ids) => ({ workspace_id: i.ws });

const ROUTES: Route[] = [
  { path: 'users/get_session_user', scopes: ['users:read'], fence: 'own' },
  // Your own profile takes a signed-in session.
  { path: 'users/update', form: () => ({ name: 'Ada B' }), scopes: ['users:read'], full: 403, fence: 'refused', writes: 'personal' },
  { path: 'workspaces/get', scopes: ['workspace:read'], fence: 'own' },
  { path: 'workspaces/getone', form: byId('ws'), scopes: ['workspace:read'], fence: 'own' },
  { path: 'workspace_users/get', form: inWs, scopes: ['users:read'], fence: 'own' },
  { path: 'workspace_users/get_ids', form: inWs, scopes: ['users:read'], fence: 'own' },
  { path: 'workspace_users/getone', form: (i) => ({ ...inWs(i), user_id: i.bob }), scopes: ['users:read'], fence: 'own' },
  { path: 'workspace_users/get_by_email', form: (i) => ({ ...inWs(i), email: 'bob@example.com' }), scopes: ['users:read'], fence: 'own' },
  { path: 'groups/get', form: inWs, scopes: ['users:read'], fence: 'own' },
  { path: 'groups/getone', form: () => ({ id: 2000000001 }), scopes: ['workspace:read', 'users:read'], full: 404, fence: 'own' },
  { path: 'channels/get', form: inWs, scopes: ['channels:read'], fence: 'empty' },
  { path: 'channels/getone', form: byId('room'), scopes: ['channels:read'], fence: 'refused' },
  { path: 'threads/get', form: (i) => ({ ...inWs(i), channel_id: i.room }), scopes: ['threads:read'], fence: 'refused' },
  { path: 'threads/getone', form: byId('thread'), scopes: ['threads:read'], fence: 'refused' },
  { path: 'threads/add', form: (i) => ({ channel_id: i.room, title: 'New', content: 'Hi' }), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'threads/update', form: (i) => ({ id: i.thread, title: 'Changed' }), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'threads/mark_read', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/mark_unread', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/mute', form: (i) => ({ id: i.thread, minutes: 5 }), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/unmute', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/star', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/unstar', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/pin', form: byId('thread'), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'threads/unpin', form: byId('thread'), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'threads/archive', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'inbox/archive', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/unarchive', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'inbox/unarchive', form: byId('thread'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'threads/move_to_channel', form: (i) => ({ id: i.thread, to_channel: i.other }), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'threads/mark_all_read', form: inWs, scopes: ['inbox:write'], fence: 'empty', writes: 'personal' },
  { path: 'threads/clear_unread', form: (i) => ({ channel_id: i.room }), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'inbox/mark_all_read', form: inWs, scopes: ['inbox:write'], fence: 'empty', writes: 'personal' },
  { path: 'threads/get_unread', form: inWs, scopes: ['inbox:read'], fence: 'empty' },
  { path: 'comments/get', form: (i) => ({ thread_id: i.thread }), scopes: ['threads:read'], fence: 'refused' },
  { path: 'comments/getone', form: byId('comment'), scopes: ['threads:read'], fence: 'refused' },
  { path: 'comments/add', form: (i) => ({ thread_id: i.thread, content: 'Hi' }), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'comments/update', form: (i) => ({ id: i.comment, content: 'Changed' }), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'conversations/get', form: inWs, scopes: ['messages:read'], fence: 'empty' },
  { path: 'conversations/getone', form: byId('conversation'), scopes: ['messages:read'], fence: 'refused' },
  { path: 'conversations/get_or_create', form: (i) => ({ ...inWs(i), user_ids: `[${i.bob}]` }), scopes: ['messages:write'], fence: 'refused', writes: 'guarded' },
  { path: 'conversations/update', form: (i) => ({ id: i.conversation, archived: 'true' }), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'conversations/archive', form: byId('conversation'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'conversations/unarchive', form: byId('conversation'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'conversations/mark_read', form: byId('conversation'), scopes: ['inbox:write'], fence: 'refused', writes: 'personal' },
  { path: 'conversations/get_unread', form: inWs, scopes: ['messages:read'], fence: 'empty' },
  { path: 'conversation_messages/get', form: (i) => ({ conversation_id: i.conversation }), scopes: ['messages:read'], fence: 'refused' },
  { path: 'conversation_messages/getone', form: byId('message'), scopes: ['messages:read'], fence: 'refused' },
  { path: 'conversation_messages/add', form: (i) => ({ conversation_id: i.conversation, content: 'Hi' }), scopes: ['messages:write'], fence: 'refused', writes: 'guarded' },
  { path: 'conversation_messages/update', form: (i) => ({ id: i.message, content: 'Changed' }), scopes: ['messages:write'], fence: 'refused', writes: 'guarded' },
  { path: 'inbox/get', form: (i) => ({ ...inWs(i), archive_filter: 'all' }), scopes: ['inbox:read'], fence: 'empty' },
  { path: 'inbox/get_count', form: inWs, scopes: ['inbox:read'], fence: 'empty' },
  { path: 'inbox/archive_all', form: inWs, scopes: ['inbox:write'], fence: 'empty', writes: 'personal' },
  { path: 'reactions/add', form: (i) => ({ thread_id: i.thread, reaction: '👍' }), scopes: ['reactions:write'], fence: 'refused', writes: 'guarded' },
  { path: 'reactions/remove', form: (i) => ({ comment_id: i.comment, reaction: '🎉' }), scopes: ['reactions:write'], fence: 'refused', writes: 'guarded' },
  { path: 'reactions/get', form: (i) => ({ message_id: i.message }), scopes: ['messages:read'], fence: 'refused' },
  { path: 'search', form: (i) => ({ ...inWs(i), query: 'Zanzibar' }), scopes: ['search:read'], fence: 'empty' },
  { path: 'search/query', form: (i) => ({ ...inWs(i), mention_self: 'true' }), scopes: ['inbox:read'], fence: 'empty' },
  // The install token in the call is the permission; no other credential comes with it.
  { path: 'integration_incoming/post_data', form: (i) => ({ install_token: i.hook, title: 'Build', content: 'From a hook' }), fence: 'own', writes: 'guarded' },
  { path: 'attachments/upload', scopes: ['files:write'], fence: 'refused', writes: 'guarded' },
  { path: 'batch', form: (i) => ({ requests: JSON.stringify([{ method: 'POST', url: '/api/v3/threads/add', body: `channel_id=${i.room}&title=Batched&content=Hi` }]) }), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'hooks/subscribe', form: (i) => ({ target_url: 'https://hooks.example.com/a', event: 'comment_added', thread_id: i.thread }), scopes: ['agents:admin', 'events:read', 'threads:read'], full: 201, fence: 'refused', writes: 'guarded' },
  { path: 'hooks/unsubscribe', form: () => ({ target_url: 'https://hooks.example.com/a' }), scopes: ['agents:admin'], fence: 'refused' },
  { path: 'comments/remove', form: byId('comment'), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
  { path: 'conversation_messages/remove', form: byId('message'), scopes: ['messages:write'], fence: 'refused', writes: 'guarded' },
  { path: 'threads/remove', form: byId('thread'), scopes: ['threads:write'], fence: 'refused', writes: 'guarded' },
];

const TABLES = ['webhook_endpoints', 'threads', 'comments', 'conversations', 'conversation_messages', 'conversation_users', 'thread_user_state', 'reactions', 'files', 'users'];

async function world() {
  const t = makeTestApp({ twistCompat: true, billing }, noStripe);
  configureWebhooks(t.db, { lookup: async () => [{ address: '93.184.215.14', family: 4 }] });
  const s = await seed(t);
  const ok = async <T>(p: Promise<{ status: number; json: T }>) => {
    const r = await p;
    assert.ok(r.status < 300, JSON.stringify(r));
    return r.json;
  };
  const other = (await ok(s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'Other', public: true }))).channel.id as number;
  const thread = (await ok(s.admin.post(`/channels/${s.channel.id}/threads`, { title: 'Zanzibar', content: 'Zanzibar' }))).thread.id as number;
  await ok(s.bobClient.post(`/threads/${thread}/comments`, { content: `[Ada](mention://user/${s.ada}) Zanzibar` }));
  const comment = (await ok(s.admin.post(`/threads/${thread}/comments`, { content: 'Zanzibar' }))).comment.id as number;
  await ok(s.admin.post('/reactions', { targetType: 'comment', targetId: comment, emoji: '🎉' }));
  const conversation = (await ok(s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.bob] }))).conversation.id as number;
  await ok(s.bobClient.post(`/conversations/${conversation}/messages`, { content: 'Zanzibar' }));
  const message = (await ok(s.admin.post(`/conversations/${conversation}/messages`, { content: 'Zanzibar' }))).message.id as number;
  const hook = (await ok(s.admin.post(`/workspaces/${s.ws}/webhooks/incoming`, { name: 'CI', channelId: s.channel.id }))) as any;
  const url = String(hook.url ?? hook.webhook?.url ?? hook.token ?? hook.webhook?.token);
  const ids: Ids = { ws: s.ws, ada: s.ada, bob: s.bob, room: s.channel.id, other, thread, comment, conversation, message, hook: url.split('/').at(-1)! };
  const pat = (scopes: readonly string[], channelIds?: number[]) =>
    issueCredential(t.db, { userId: s.ada, kind: 'pat', scopes: [...scopes], ...(channelIds ? { channelIds } : {}) }).token;
  const call = async (r: Route, token: string) => {
    // The per-person rate limits aren't what's under test.
    for (const bucket of Object.values(t.deps.buckets)) bucket.take = () => true;
    let body: FormData | URLSearchParams = new URLSearchParams(Object.entries(r.form?.(ids) ?? {}).map(([k, v]) => [k, String(v)]));
    if (r.path === 'attachments/upload') {
      body = new FormData();
      body.append('file', new Blob(['hello']), 'a.txt');
    }
    const res = await t.app.request('/api/v3/' + r.path, {
      method: 'POST', headers: r.path === 'integration_incoming/post_data' ? {} : { authorization: 'Bearer ' + token }, body,
    });
    const json = (await res.json()) as any;
    // A batch answers 200 and carries each call's own answer.
    if (r.path === 'batch' && res.status === 200) return { status: json[0].code as number, text: String(json[0].body) };
    return { status: res.status, text: JSON.stringify(json) };
  };
  const state = () => JSON.stringify(TABLES.map((name) => all(t.db, `SELECT * FROM ${name} ORDER BY rowid`)));
  return { t, s, ids, pat, call, state };
}

const without = (scope: string) => SCOPES.filter((s) => s !== scope);

test('the table above names every Twist-compatible route', async () => {
  const w = await world();
  try {
    const mounted = new Set(w.t.app.routes.filter((r) => r.path.startsWith('/api/v3/') && !r.path.includes('*')).map((r) => r.path.slice('/api/v3/'.length)));
    assert.ok(mounted.size > 50, String(mounted.size));
    assert.deepEqual(ROUTES.map((r) => r.path).sort(), [...mounted].sort());
  } finally {
    w.t.cleanup();
  }
});

test('without its scope, no route answers or changes anything', async () => {
  const w = await world();
  try {
    const wrong: string[] = [];
    let refused = 0;
    for (const r of ROUTES) {
      for (const scope of r.scopes ?? []) {
        const before = w.state();
        const res = await w.call(r, w.pat(without(scope)));
        if (res.status !== 403) wrong.push(`${r.path} without ${scope}: ${res.status} ${res.text.slice(0, 200)}`);
        if (w.state() !== before) wrong.push(`${r.path} changed something`);
        refused++;
      }
    }
    assert.deepEqual(wrong, []);
    assert.ok(refused >= 55, String(refused));
  } finally {
    w.t.cleanup();
  }
});

test('fenced into another channel, a token sees and changes nothing here', async () => {
  const w = await world();
  try {
    const token = w.pat(SCOPES.filter((s) => !['members:admin', 'apps:admin', 'export:admin', 'audit:read'].includes(s)), [w.ids.other]);
    const wrong: string[] = [];
    const seen: Record<string, number> = { refused: 0, empty: 0, own: 0 };
    for (const r of ROUTES) {
      const before = w.state();
      const res = await w.call(r, token);
      if (res.text.includes('Zanzibar')) wrong.push(`${r.path} showed a post: ${res.text.slice(0, 200)}`);
      if (r.fence === 'refused' && ![403, 404].includes(res.status)) wrong.push(`${r.path}: ${res.status} ${res.text.slice(0, 200)}`);
      if (r.path !== 'integration_incoming/post_data' && w.state() !== before) wrong.push(`${r.path} changed something`);
      seen[r.fence!]!++;
    }
    assert.deepEqual(wrong, []);
    assert.ok(seen.refused! >= 35 && seen.empty! >= 10, JSON.stringify(seen));
  } finally {
    w.t.cleanup();
  }
});

test('a read-only workspace takes no posts, edits or files, and with every scope and a paid workspace each route works', async () => {
  const w = await world();
  try {
    const token = w.pat(SCOPES);
    const status = (value: string) => run(w.t.db, 'UPDATE workspaces SET billing_status = ?, trial_ends_at = ? WHERE id = ?', value, now() - 10, w.ids.ws);
    const wrong: string[] = [];
    let guarded = 0;
    for (const r of ROUTES) {
      status('canceled');
      if (r.writes === 'guarded') {
        const before = w.state();
        const res = await w.call(r, token);
        if (res.status !== 402) wrong.push(`${r.path} in a read-only workspace: ${res.status} ${res.text.slice(0, 200)}`);
        if (w.state() !== before) wrong.push(`${r.path} changed something`);
        guarded++;
      }
      status('comp');
      const res = await w.call(r, token);
      if (res.status !== (r.full ?? 200)) wrong.push(`${r.path}: ${res.status} ${res.text.slice(0, 200)}`);
    }
    assert.deepEqual(wrong, []);
    assert.ok(guarded >= 17, String(guarded));
    const file = one<{ workspace_id: number; uploader: number; file_name: string }>(w.t.db, 'SELECT workspace_id, uploader, file_name FROM files')!;
    assert.deepEqual({ ...file }, { workspace_id: w.ids.ws, uploader: w.ids.ada, file_name: 'a.txt' });
    assert.equal(one<{ n: number }>(w.t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'uploadFile'")!.n, 1, 'an upload has its audit row');
  } finally {
    w.t.cleanup();
  }
});

test('a token bound to one workspace uploads into it, not into the first one its owner joined', async () => {
  const w = await world();
  try {
    const made = await w.s.admin.post('/workspaces', { name: 'Second' });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const second = made.json.workspace.id as number;
    run(w.t.db, "UPDATE workspaces SET billing_status = 'comp'");
    const token = issueCredential(w.t.db, { userId: w.ids.ada, kind: 'pat', scopes: ['files:write'], workspaceId: second }).token;
    const res = await w.call(ROUTES.find((r) => r.path === 'attachments/upload')!, token);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(all<{ workspace_id: number }>(w.t.db, 'SELECT workspace_id FROM files').map((f) => f.workspace_id), [second]);
  } finally {
    w.t.cleanup();
  }
});
