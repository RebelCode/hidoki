import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';
import { capture } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const nowSec = () => Math.floor(Date.now() / 1000);

// What the Messages list shows as unread: its rows (not archived), unread and not muted.
async function listedUnread(c: Client, wsId: number): Promise<number[]> {
  const body = (await c.get(`/workspaces/${wsId}/conversations`)).json;
  const rows = (body.conversations ?? body.data) as { id: number; unread: boolean; mutedUntil: number | null }[];
  return rows.filter((r) => r.unread && !(r.mutedUntil && r.mutedUntil > nowSec())).map((r) => r.id).sort((a, b) => a - b);
}

const sidebarCount = async (c: Client, wsId: number) => (await c.get(`/workspaces/${wsId}/unread`)).json.messages as number;

async function world() {
  const { admin, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const bob = await inviteUser(t, admin, ws.id, 'bob@example.com');
  const cy = await inviteUser(t, admin, ws.id, 'cy@example.com');
  const dm = async (from: Client, to: number[]) => {
    const id = (await from.post(`/workspaces/${ws.id}/conversations`, { userIds: to })).json.conversation.id as number;
    await from.post(`/conversations/${id}/messages`, { content: 'hello' });
    return id;
  };
  return { ws: ws.id, ann, bob, cy, dm };
}

test('the Messages count is the number of conversations the Messages list shows unread', async () => {
  const { ws, ann, bob, cy, dm } = await world();
  const a = await dm(ann.client, [bob.user.id]);
  const b = await dm(cy.client, [bob.user.id]);
  const c = await dm(ann.client, [bob.user.id, cy.user.id]);
  const agree = async (why: string, expected: number[]) => {
    const shown = await listedUnread(bob.client, ws);
    assert.deepEqual(shown, [...expected].sort((x, y) => x - y), `${why}: the list`);
    assert.equal(await sidebarCount(bob.client, ws), shown.length, `${why}: the count`);
  };
  await agree('three unread conversations', [a, b, c]);

  // Archived and still unread, as Twist DMs archived there come over in an import: hidden from the list.
  await bob.client.post(`/conversations/${a}/archive`);
  await agree('one archived while unread', [b, c]);
  run(t.db, 'UPDATE conversation_users SET archived = 1 WHERE conversation_id = ? AND user_id = ?', b, bob.user.id);
  await agree('one archived by an import', [c]);

  await bob.client.post(`/conversations/${c}/mute`, { until: nowSec() + 3600 });
  await agree('the last one muted', []);
  await bob.client.post(`/conversations/${c}/mute`, { until: nowSec() - 1 });
  await agree('a mute that has run out', [c]);

  await bob.client.post(`/conversations/${a}/unarchive`);
  await agree('one unarchived', [a, c]);
  await ann.client.post(`/conversations/${a}/messages`, { content: 'again' });
  await cy.client.post(`/conversations/${b}/messages`, { content: 'a new message brings it back' });
  await agree('a new message in an archived one', [a, b, c]);
});

test('archiving, unarchiving and muting a conversation send the new counts', async () => {
  const { ws, ann, bob, dm } = await world();
  const id = await dm(ann.client, [bob.user.id]);
  const events = capture(t);
  for (const [path, body, messages] of [
    ['archive', {}, 0], ['unarchive', {}, 1], ['mute', { until: nowSec() + 3600 }, 0], ['mute', { until: null }, 1],
  ] as const) {
    events.clear();
    assert.equal((await bob.client.post(`/conversations/${id}/${path}`, body)).status, 200);
    const counts = events.sent.filter((s) => s.event.type === 'unread.updated');
    assert.deepEqual(counts.map((s) => s.userIds), [[bob.user.id]], `${path} sends bob the counts`);
    assert.equal((counts[0]!.event.data as { messages: number }).messages, messages, `${path} ${JSON.stringify(body)}`);
  }
});
