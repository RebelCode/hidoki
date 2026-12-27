import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp } from '../testing.ts';

const SCOPES = ['threads:read', 'channels:read', 'events:read'];

const socket = () => {
  const msgs: any[] = [];
  const fake = { readyState: 1, OPEN: 1, bufferedAmount: 0, send: (p: string) => msgs.push(JSON.parse(p)), close() {}, terminate() {}, on() {}, ping() {} };
  return { msgs, conn: { ws: fake, userId: null, credential: null, alive: true } as any };
};

test("a channel-fenced key's socket gets reference rows redacted the way REST gives them", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const pubT = await newThread(w.admin, w.pub, { title: 'Public target' });
    const key = issueCredential(t.db, { userId: w.ids.bob, kind: 'oat', scopes: SCOPES, workspaceId: w.ws, channelIds: [w.pub] }).token;
    const fenced = socket();
    t.deps.hub.onMessage(fenced.conn, { type: 'auth', token: key });
    assert.equal(fenced.conn.userId, w.ids.bob);
    const session = socket();
    const bobSession = w.bob.cookie!.slice(w.bob.cookie!.indexOf('=') + 1);
    t.deps.hub.onMessage(session.conn, { type: 'auth', token: bobSession });

    const privT = await newThread(w.bob, w.priv, { title: 'Wombat acquisition', content: `see [it](/w/${w.ws}/ch/${w.pub}/t/${pubT.id})` });
    await new Promise((r) => setTimeout(r, 50));
    const ref = (msgs: any[]) => msgs.find((m) => m.type === 'comment.created' && m.data?.systemMessage?.type === 'REFERENCE');

    assert.equal(ref(session.msgs)?.data.systemMessage.threadId, privT.id, 'control: bob in person sees the private thread id');
    const live = ref(fenced.msgs);
    assert.ok(live, 'the fenced socket still gets the row');
    const rest = await t.app.request(`/api/v1/threads/${pubT.id}/comments`, { headers: { authorization: `Bearer ${key}` } });
    const restRow = ((await rest.json()) as any).data.find((c: any) => c.id === live.data.id);
    assert.equal(restRow.systemMessage.redacted, true);
    assert.deepEqual(live.data.systemMessage, restRow.systemMessage);
    assert.equal(live.data.creator, null);
  } finally {
    t.cleanup();
  }
});
