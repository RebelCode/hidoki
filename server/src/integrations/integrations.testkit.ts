import { randomBytes } from 'node:crypto';
import { makeApiApp } from '../api/testkit.ts';
import type { ModelRequest, ModelResponse } from '../butler/model.ts';
import { useButlerProvider } from '../routes/butler.ts';
import { newThread } from '../routes/threads.testkit.ts';
import { inviteUser, setupAdmin } from '../testing.ts';
import { IntegrationError, useIntegrationTransport, type OutboundRequest } from './http.ts';

// A workspace with fake GitHub and Notion behind the integration transport. Nothing leaves the
// process: every request lands in calls, and the fakes answer like the real APIs do.

export const GH_TOKEN = 'test-github-token-0123456789abcdef';
export const NOTION_TOKEN = 'test-notion-token-0123456789abcdef';
export const PAGE_ID = '11111111-2222-3333-4444-555555555555';
export const DS_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const EVIL_ID = '99999999-8888-7777-6666-555555555555';

export type Seen = OutboundRequest & { url: string; headers: Record<string, string>; pathname: string };

export function fakeProviders(deps: Parameters<typeof useIntegrationTransport>[0]) {
  const calls: Seen[] = [];
  const issues = new Map<string, { state: 'open' | 'closed'; title: string }>();
  const fake = { calls, issues, repos: ['acme/web', 'acme/api'], nextIssue: 41, pages: [] as { parent: any; properties: any; children: any[] }[], down: false };
  useIntegrationTransport(deps, async (req) => {
    const pathname = new URL(req.url).pathname;
    calls.push({ ...req, pathname });
    if (fake.down) throw new IntegrationError('unreachable', 'offline');
    const expected = req.provider === 'github' ? GH_TOKEN : NOTION_TOKEN;
    if (req.headers.authorization !== `Bearer ${expected}`) return { status: 401, json: { message: 'Bad credentials' } };
    const m = (re: RegExp) => re.exec(pathname);
    if (req.provider === 'github') {
      if (req.method === 'GET' && pathname === '/user') return { status: 200, json: { login: 'acme-bot' } };
      if (req.method === 'GET' && pathname === '/user/repos') {
        return { status: 200, json: fake.repos.map((full_name) => ({ full_name, private: true, archived: false, has_issues: true })) };
      }
      let r = m(/^\/repos\/([^/]+)\/([^/]+)\/issues$/);
      if (r && req.method === 'POST') {
        const repo = `${r[1]}/${r[2]}`;
        if (!fake.repos.includes(repo)) return { status: 404, json: { message: 'Not Found' } };
        const number = ++fake.nextIssue;
        const body = req.body as { title: string };
        issues.set(`${repo}#${number}`, { state: 'open', title: body.title });
        return { status: 201, json: { number, html_url: `https://github.com/${repo}/issues/${number}`, state: 'open', title: body.title } };
      }
      r = m(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
      if (r && req.method === 'GET') {
        const key = `${r[1]}/${r[2]}#${r[3]}`;
        const issue = issues.get(key);
        if (!issue) return { status: 404, json: { message: 'Not Found' } };
        return { status: 200, json: { number: Number(r[3]), html_url: `https://github.com/${r[1]}/${r[2]}/issues/${r[3]}`, ...issue, state_reason: issue.state === 'closed' ? 'completed' : null } };
      }
      return { status: 404, json: { message: 'Not Found' } };
    }
    const title = (text: string) => [{ plain_text: text }];
    const page = { object: 'page', id: PAGE_ID, url: 'https://www.notion.so/Meeting-notes-111', properties: { title: { type: 'title', title: title('Meeting notes') } } };
    const source = { object: 'data_source', id: DS_ID, title: title('Decisions log'), properties: { Topic: { type: 'title' }, Status: { type: 'select' } } };
    if (req.method === 'GET' && pathname === '/v1/users/me') return { status: 200, json: { object: 'user', type: 'bot', bot: { workspace_name: 'Acme Notion' } } };
    if (req.method === 'POST' && pathname === '/v1/search') return { status: 200, json: { results: [page, source], has_more: false, next_cursor: null } };
    if (req.method === 'GET' && pathname === `/v1/pages/${PAGE_ID}`) return { status: 200, json: page };
    if (req.method === 'GET' && pathname === `/v1/data_sources/${DS_ID}`) return { status: 200, json: source };
    if (req.method === 'POST' && pathname === '/v1/pages') {
      const body = req.body as { parent: any; properties: any; children: any[] };
      fake.pages.push(body);
      const n = fake.pages.length;
      return { status: 200, json: { object: 'page', id: `0000000${n}-0000-0000-0000-000000000000`, url: `https://www.notion.so/Notes-${n}` } };
    }
    return { status: 404, json: { object: 'error', code: 'object_not_found' } };
  });
  return fake;
}

// A scripted model: each call takes the next answer; the requests it saw are kept.
export function fakeModel(deps: Parameters<typeof useButlerProvider>[0], turns: (ModelResponse | ((req: ModelRequest) => ModelResponse))[]) {
  const seen: ModelRequest[] = [];
  let i = 0;
  useButlerProvider(deps, {
    async send(req) {
      seen.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })));
      const turn = turns[Math.min(i++, turns.length - 1)]!;
      return typeof turn === 'function' ? turn(req) : turn;
    },
  });
  return seen;
}

let seq = 0;
export const toolCall = (name: string, input: Record<string, unknown>): ModelResponse =>
  ({ content: [{ type: 'tool_use', id: `tu_i${++seq}`, name, input }], stopReason: 'tool_use' });
export const reply = (text: string): ModelResponse => ({ content: [{ type: 'text', text }], stopReason: 'end_turn' });

export async function integrationWorld(config: Record<string, unknown> = {}) {
  const t = makeApiApp({ secretKey: randomBytes(32).toString('base64'), ...config });
  const fake = fakeProviders(t.deps);
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
  const guest = await inviteUser(t as any, admin, ws, 'guest@example.com', 'GUEST');
  const dev = (await admin.post(`/workspaces/${ws}/channels`, { name: 'dev', userIds: [bob.user.id, guest.user.id] })).json.channel.id as number;
  const secret = (await admin.post(`/workspaces/${ws}/channels`, { name: 'secret', public: false })).json.channel.id as number;
  const thread = await newThread(bob.client, dev, { title: 'Login breaks on Safari', content: 'Since Monday the login button does nothing on Safari 19.' });
  const reply1 = (await bob.client.post(`/threads/${thread.id}/comments`, { content: 'Repro: open /login in Safari, click Sign in, nothing happens. Console shows a CSP error.' })).json.comment;
  const hidden = await newThread(admin, secret, { title: 'Private plans', content: 'Only admins see this.' });
  const connect = (provider: 'github' | 'notion', token = provider === 'github' ? GH_TOKEN : NOTION_TOKEN) =>
    admin.put(`/workspaces/${ws}/integrations/${provider}`, { token });
  return {
    t, fake, admin, adminId: user.id as number, bob: bob.client, bobId: bob.user.id as number, guest: guest.client, ws, dev, secret,
    thread, comment: reply1 as { id: number }, hidden, connect,
  };
}
