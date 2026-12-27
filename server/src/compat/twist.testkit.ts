import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

export type Opts = { token?: string; form?: Record<string, string>; json?: unknown };

export async function seed(t: ReturnType<typeof makeTestApp>) {
  const a = await setupAdmin(t);
  const bob = await inviteUser(t, a.admin, a.workspace.id, 'bob@example.com');
  const channel = (await a.admin.post('/workspaces/' + a.workspace.id + '/channels', { name: 'General', public: true })).json.channel;
  await bob.client.post('/channels/' + channel.id + '/join');
  const bobToken = (await bob.client.post('/me/tokens', { name: 'x' })).json.token as string;
  const adminToken = (await a.admin.post('/me/tokens', { name: 'x' })).json.token as string;
  return { ws: a.workspace.id as number, ada: a.user.id as number, bob: bob.user.id as number, channel, adminToken, bobToken, admin: a.admin, bobClient: bob.client };
}

export async function v3(t: ReturnType<typeof makeTestApp>, method: string, path: string, o: Opts = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = 'Bearer ' + o.token;
  let body: string | undefined;
  if (o.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(o.form).toString();
  } else if (o.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.json);
  }
  const res = await t.app.request('/api/v3/' + path, { method, headers, body });
  return { status: res.status, json: (await res.json()) as any };
}

export async function extraUser(t: ReturnType<typeof makeTestApp>, s: Awaited<ReturnType<typeof seed>>, email: string, role: 'USER' | 'GUEST' = 'USER') {
  const u = await inviteUser(t, s.admin, s.ws, email, role);
  const token = (await u.client.post('/me/tokens', { name: 'x' })).json.token as string;
  return { id: u.user.id as number, client: u.client, token };
}
