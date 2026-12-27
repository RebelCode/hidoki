import type { DownloadOptions } from './download.ts';
import type { Dump } from './testdump.ts';

type Row = Record<string, any>;

// A Twist that answers from a dump the way the API does for one person's token: their channels and
// conversations only, newest first. `since` hides comments and messages posted before it.
export function fakeTwist(d: Dump, opts: { me: number; since?: number }) {
  const calls: string[] = [];
  const mine = (c: Row) => c.public === true || c.user_ids.includes(opts.me);
  const channels = () => d.channels.filter(mine);
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const page = (rows: Row[], key: string, q: URLSearchParams) => {
    const older = q.get('older_than_ts');
    return json(rows
      .filter((r) => older === null || r[key] < Number(older))
      .sort((a, b) => b[key] - a[key] || b.id - a.id)
      .slice(0, Number(q.get('limit') ?? 20)));
  };
  const shown = (rows: Row[] = []) => rows.filter((r) => opts.since === undefined || r.posted_ts >= opts.since);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v\d\//, '');
    const q = url.searchParams;
    if (url.host !== 'api.twist.com' || (init?.method ?? 'GET') !== 'GET') throw new Error('unexpected request in a test: ' + url.host);
    calls.push(path + url.search);
    const archived = q.get('archived') === 'true';
    switch (path) {
      case 'workspaces/get': return json([d.workspace]);
      case 'users/get_session_user': return json({ id: opts.me, email: d.users.find((u) => u.id === opts.me)?.email });
      case 'workspace_users/get': return json(archived ? [] : d.users);
      case 'groups/get': return json(d.groups);
      case 'channels/get': return json(channels().filter((c) => !!c.archived === archived));
      case 'channels/getone': return json(d.channels.find((c) => c.id === Number(q.get('id'))));
      case 'threads/get': {
        const visible = channels().filter((c) => !q.get('channel_id') || c.id === Number(q.get('channel_id'))).flatMap((c) => d.threads[c.id] ?? []);
        return page(visible.filter((t) => !q.get('archived') || !!t.is_archived === archived), 'last_updated_ts', q);
      }
      case 'comments/get': return page(shown(d.comments[Number(q.get('thread_id'))]), 'posted_ts', q);
      case 'conversations/get': return page(d.conversations.filter((c) => c.user_ids.includes(opts.me) && !!c.archived === archived), 'last_active_ts', q);
      case 'conversation_messages/get': return page(shown(d.messages[Number(q.get('conversation_id'))]), 'posted_ts', q);
      case 'inbox/get': case 'threads/get_unread': case 'conversations/get_unread': return json([]);
      default: return new Response('{}', { status: 404 });
    }
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

export const noDownloads: DownloadOptions = {
  resolve: async () => [],
  transport: async () => ({ status: 404, headers: {}, body: (async function* () {})(), destroy: () => {} }),
};
