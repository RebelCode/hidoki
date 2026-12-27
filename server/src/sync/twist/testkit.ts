import type { Config } from '../../config.ts';
import type { FetchFn } from '../../importers/twist/client.ts';
import { all, jsonParse, now, run, tx, type DB } from '../../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../../testing.ts';
import { twistSync } from './engine.ts';
import { seal } from './secrets.ts';
import { ensureSyncRow, putMap, updateSync } from './store.ts';

type Target = { request(input: string, init?: RequestInit): Response | Promise<Response> };

export const FAKE_HOST = 'twist.test';

const POSTS: Record<string, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };

export function closeSendWindow(local: DB, remote: DB, seconds = 300) {
  for (const s of all<{ kind: string; candidates: string }>(local, "SELECT kind, candidates FROM twist_sends WHERE status IN ('quarantined', 'reviewing')")) {
    for (const id of jsonParse<number[]>(s.candidates, [])) run(remote, `UPDATE ${POSTS[s.kind]} SET posted_at = posted_at - ? WHERE id = ?`, seconds, id);
  }
  run(local, "UPDATE twist_sends SET created_at = created_at - ? WHERE status IN ('quarantined', 'reviewing')", seconds);
}

export function routeFetch(hosts: Record<string, Target>, hook?: (path: string, init: RequestInit | undefined, send: () => Promise<Response>) => Promise<Response>): FetchFn {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const target = hosts[url.host];
    if (!target) throw new Error('network blocked in tests: ' + url.host);
    // Twist takes a subscription from any token, and for events Hidoki doesn't have.
    const send = async () => (url.host === FAKE_HOST && /\/hooks\/(?:un)?subscribe$/.test(url.pathname)
      ? Response.json('ok') : target.request(url.pathname + url.search, init));
    return hook ? hook(url.pathname, init, send) : send();
  }) as FetchFn;
}

export async function syncPair(opts: { hook?: Parameters<typeof routeFetch>[1]; publicUrl?: string; config?: Partial<Config> } = {}) {
  const a = makeTestApp({ secretKey: 'test-secret', ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}), ...opts.config });
  const b = makeTestApp({ twistCompat: true });
  const A = await setupAdmin(a);
  const B = await setupAdmin(b);
  await inviteUser(b, B.admin, B.workspace.id, 'zed@example.com');
  for (const name of ['random', 'misc']) await B.admin.post(`/workspaces/${B.workspace.id}/channels`, { name });
  const benA = await inviteUser(a, A.admin, A.workspace.id, 'ben@example.com');
  const benB = await inviteUser(b, B.admin, B.workspace.id, 'ben@example.com');
  const chA = (await A.admin.post(`/workspaces/${A.workspace.id}/channels`, { name: 'general', userIds: [benA.user.id] })).json.channel;
  const chB = (await B.admin.post(`/workspaces/${B.workspace.id}/channels`, { name: 'general', userIds: [benB.user.id] })).json.channel;
  await B.admin.post(`/channels/${chB.id}/threads`, { title: 'Older', content: 'Before sync' });
  b.db.prepare('UPDATE threads SET posted_at = posted_at - 100, last_updated_at = last_updated_at - 100').run();
  const benToken = (await b.client().post('/auth/login', { email: 'ben@example.com', password: 'password123' })).json.token as string;
  const catA = await inviteUser(a, A.admin, A.workspace.id, 'cat@example.com', 'ADMIN');
  const catB = await inviteUser(b, B.admin, B.workspace.id, 'cat@example.com');
  const ws = A.workspace.id;
  tx(a.db, () => {
    putMap(a.db, ws, 'workspace', B.workspace.id, ws);
    putMap(a.db, ws, 'user', B.user.id, A.user.id);
    putMap(a.db, ws, 'user', benB.user.id, benA.user.id);
    putMap(a.db, ws, 'user', catB.user.id, catA.user.id);
    putMap(a.db, ws, 'channel', chB.id, chA.id);
    ensureSyncRow(a.db, ws);
    updateSync(a.db, ws, {
      enabled: 1, twist_workspace_id: B.workspace.id, api_base: `http://${FAKE_HOST}/api/v3/`, oauth_base: `http://${FAKE_HOST}`,
      sync_token_enc: seal({ secretKey: 'test-secret' }, B.token), sync_twist_user_id: B.user.id, hook_secret: 'h'.repeat(32),
      threads_cursor: now() - 5, conversations_cursor: now() - 5, cycles: 1, sync_dms: 1,
    });
    a.db.prepare('INSERT INTO twist_sync_channels (workspace_id, channel_id, added_at) VALUES (?, ?, ?)').run(ws, chA.id, now());
  });
  const engine = twistSync(a.deps);
  engine.options.fetch = routeFetch({ [FAKE_HOST]: b.app }, opts.hook);
  engine.options.sweepEvery = 1000;
  const connect = (localUserId: number, twistUserId: number, token: string) => tx(a.db, () => a.db.prepare(
    'INSERT INTO twist_user_tokens (workspace_id, user_id, twist_user_id, access_token_enc, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(ws, localUserId, twistUserId, seal({ secretKey: 'test-secret' }, token), now()));
  return {
    a, b, A, B, benA, benB, catA, catB, chA, chB, benToken, ws, engine, connect,
    twist: async (path: string, body: object, token = B.token) => {
      const res = await b.app.request('/api/v3/' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    },
    pairChannels: async (name: string, local: { public: boolean; userIds: number[] }, remote: { public: boolean; userIds: number[] }, opts: { scope?: boolean } = {}) => {
      const la = (await A.admin.post(`/workspaces/${A.workspace.id}/channels`, { name, ...local })).json.channel;
      const rb = (await B.admin.post(`/workspaces/${B.workspace.id}/channels`, { name, ...remote })).json.channel;
      tx(a.db, () => {
        putMap(a.db, ws, 'channel', rb.id, la.id);
        if (opts.scope !== false) a.db.prepare('INSERT INTO twist_sync_channels (workspace_id, channel_id, added_at) VALUES (?, ?, ?)').run(ws, la.id, now());
      });
      return { la, rb };
    },
    cycle: () => engine.runCycle(ws),
    cleanup: () => {
      a.cleanup();
      b.cleanup();
    },
  };
}
