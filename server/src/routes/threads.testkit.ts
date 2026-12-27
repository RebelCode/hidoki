import { inviteUser, setupAdmin, type Client, type makeTestApp } from '../testing.ts';
import type { RealtimeEvent } from '../realtime/hub.ts';

type TestApp = ReturnType<typeof makeTestApp>;

export async function world(t: TestApp) {
  const { admin, user: adminUser, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bob = await inviteUser(t, admin, ws, 'bob@example.com', 'USER');
  const cara = await inviteUser(t, admin, ws, 'cara@example.com', 'USER');
  const dan = await inviteUser(t, admin, ws, 'dan@example.com', 'USER');
  const guest = await inviteUser(t, admin, ws, 'guest@example.com', 'GUEST');
  const ids = { admin: adminUser.id as number, bob: bob.user.id as number, cara: cara.user.id as number, dan: dan.user.id as number, guest: guest.user.id as number };
  const channel = async (body: Record<string, unknown>) => {
    const res = await admin.post(`/workspaces/${ws}/channels`, body);
    if (res.status !== 201) throw new Error(`channel failed: ${JSON.stringify(res.json)}`);
    return res.json.channel.id as number;
  };
  const pub = await channel({ name: 'Dev', userIds: [ids.bob, ids.cara] });
  const priv = await channel({ name: 'Secret', public: false, userIds: [ids.bob] });
  const guestRoom = await channel({ name: 'Clients', public: false, userIds: [ids.guest] });
  return { ws, ids, admin, bob: bob.client, cara: cara.client, dan: dan.client, guest: guest.client, pub, priv, guestRoom };
}

export async function newThread(client: Client, channelId: number, body: Record<string, unknown> = {}) {
  const res = await client.post(`/channels/${channelId}/threads`, { title: 'Release plan', content: 'Shipping on Friday', ...body });
  if (res.status !== 201) throw new Error(`thread failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.thread as { id: number; lastObjIndex: number; [k: string]: any };
}

export async function comment(client: Client, threadId: number, body: Record<string, unknown> = {}) {
  const res = await client.post(`/threads/${threadId}/comments`, { content: 'Sounds good', ...body });
  if (res.status !== 201) throw new Error(`comment failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.comment as { id: number; objIndex: number; [k: string]: any };
}

export async function inboxIds(client: Client, ws: number, filter = 'active'): Promise<number[]> {
  const res = await client.get(`/workspaces/${ws}/inbox?filter=${filter}`);
  if (res.status !== 200) throw new Error(`inbox failed: ${JSON.stringify(res.json)}`);
  return res.json.threads.map((t: { id: number }) => t.id);
}

export const mention = (name: string, id: number) => `[${name}](mention://user/${id})`;

export function capture(t: TestApp) {
  const sent: { userIds: number[]; event: RealtimeEvent }[] = [];
  const hub = t.deps.hub;
  const original = hub.publish.bind(hub);
  hub.publish = (userIds, event) => {
    const list = [...new Set(userIds)];
    sent.push({ userIds: list, event });
    original(list, event);
  };
  return {
    sent,
    clear: () => sent.splice(0),
    recipients(type: string, match: (data: any) => boolean = () => true): number[] {
      return [...new Set(sent.filter((s) => s.event.type === type && match(s.event.data)).flatMap((s) => s.userIds))].sort((a, b) => a - b);
    },
  };
}

export async function pending(t: TestApp, client: Client, method: string, url: string, body: unknown) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      await gate;
      ctrl.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      ctrl.close();
    },
  });
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-requested-with': 'hidoki' };
  if (client.cookie) headers.cookie = client.cookie;
  const res = Promise.resolve(t.app.request(`/api/v1${url}`, { method, headers, body: stream, duplex: 'half' } as RequestInit))
    .then(async (r) => ({ status: r.status, json: (await r.json().catch(() => null)) as any }));
  await new Promise((r) => setTimeout(r, 20));
  return { release, res };
}

export const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
