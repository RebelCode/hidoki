import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inviteUser, makeTestApp, setupAdmin, type Client } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function world() {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const bob = await inviteUser(t, admin, ws.id, 'bob@example.com');
  const cy = await inviteUser(t, admin, ws.id, 'cy@example.com');
  const guest = await inviteUser(t, admin, ws.id, 'guest@example.com', 'GUEST');
  return { admin, adminUser, ws, ann, bob, cy, guest };
}

const open = async (c: Client, wsId: number, userIds: number[], extra: object = {}) => c.post(`/workspaces/${wsId}/conversations`, { userIds, ...extra });

test('get-or-create is idempotent for an exact member set', async () => {
  const { ws, ann, bob, cy } = await world();
  const first = await open(ann.client, ws.id, [bob.user.id]);
  assert.equal(first.status, 201);
  const again = await open(ann.client, ws.id, [bob.user.id]);
  assert.equal(again.status, 200);
  assert.equal(again.json.conversation.id, first.json.conversation.id);
  const fromBob = await open(bob.client, ws.id, [ann.user.id]);
  assert.equal(fromBob.json.conversation.id, first.json.conversation.id);
  assert.deepEqual(first.json.conversation.userIds, [ann.user.id, bob.user.id].sort((a, b) => a - b));

  const group = await open(ann.client, ws.id, [cy.user.id, bob.user.id]);
  assert.notEqual(group.json.conversation.id, first.json.conversation.id);
  const groupAgain = await open(cy.client, ws.id, [bob.user.id, ann.user.id, ann.user.id]);
  assert.equal(groupAgain.json.conversation.id, group.json.conversation.id);

  const titled = await open(ann.client, ws.id, [bob.user.id], { title: 'Launch' });
  assert.equal(titled.status, 201);
  assert.notEqual(titled.json.conversation.id, first.json.conversation.id);
  const titledAgain = await open(ann.client, ws.id, [bob.user.id], { title: 'Launch' });
  assert.notEqual(titledAgain.json.conversation.id, titled.json.conversation.id);

  assert.equal((await open(ann.client, ws.id, [])).status, 400);
  assert.equal((await open(ann.client, ws.id, [ann.user.id])).status, 400);
  assert.equal((await open(ann.client, ws.id, [9999])).status, 400);
  const count = t.db.prepare('SELECT count(*) AS n FROM conversations').get() as { n: number };
  assert.equal(count.n, 4);
});

test('create with a first message posts it once', async () => {
  const { ws, ann, bob } = await world();
  const res = await open(ann.client, ws.id, [bob.user.id], { content: 'hello' });
  assert.equal(res.json.conversation.lastObjIndex, 0);
  assert.equal(res.json.conversation.snippet, 'hello');
  const msgs = await bob.client.get(`/conversations/${res.json.conversation.id}/messages`);
  assert.deepEqual(msgs.json.messages.map((m: { content: string }) => m.content), ['hello']);
});

test('every conversation route is 404 for non-members, including workspace admins', async () => {
  const { admin, ws, ann, bob, cy } = await world();
  const conv = (await open(ann.client, ws.id, [bob.user.id], { content: 'secret' })).json.conversation;
  const msg = (await ann.client.get(`/conversations/${conv.id}/messages`)).json.messages[0];
  const id = conv.id;

  for (const outsider of [cy.client, admin]) {
    const results = await Promise.all([
      outsider.get(`/conversations/${id}`),
      outsider.patch(`/conversations/${id}`, { title: 'x' }),
      outsider.post(`/conversations/${id}/users`, { userIds: [cy.user.id] }),
      outsider.del(`/conversations/${id}/users/${bob.user.id}`),
      outsider.post(`/conversations/${id}/archive`),
      outsider.post(`/conversations/${id}/unarchive`),
      outsider.post(`/conversations/${id}/read`),
      outsider.post(`/conversations/${id}/mute`, { until: null }),
      outsider.get(`/conversations/${id}/messages`),
      outsider.post(`/conversations/${id}/messages`, { content: 'hi' }),
      outsider.patch(`/messages/${msg.id}`, { content: 'hi' }),
      outsider.del(`/messages/${msg.id}`),
    ]);
    assert.deepEqual(results.map((r) => r.status), Array(12).fill(404));
    const list = await outsider.get(`/workspaces/${ws.id}/conversations`);
    assert.deepEqual(list.json.conversations, []);
  }
  const after = (await ann.client.get(`/conversations/${id}/messages`)).json.messages;
  assert.deepEqual(after.map((m: { content: string }) => m.content), ['secret']);
});

test('unread follows last_read_obj_index and read never moves backwards', async () => {
  const { ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  for (const text of ['one', 'two', 'three']) await ann.client.post(`/conversations/${id}/messages`, { content: text });

  const own = (await ann.client.get(`/conversations/${id}`)).json.conversation;
  assert.equal(own.unread, false);
  assert.equal(own.lastReadObjIndex, 2);
  const theirs = (await bob.client.get(`/conversations/${id}`)).json.conversation;
  assert.equal(theirs.unread, true);
  assert.equal(theirs.lastReadObjIndex, -1);
  assert.equal(theirs.lastObjIndex, 2);

  const partial = await bob.client.post(`/conversations/${id}/read`, { objIndex: 0 });
  assert.equal(partial.json.conversation.lastReadObjIndex, 0);
  assert.equal(partial.json.conversation.unread, true);
  assert.equal((await bob.client.post(`/conversations/${id}/read`, { objIndex: -1 })).json.conversation.lastReadObjIndex, 0);
  assert.equal((await bob.client.post(`/conversations/${id}/read`, { objIndex: 99 })).json.conversation.lastReadObjIndex, 2);
  assert.equal((await bob.client.post(`/conversations/${id}/read`)).json.conversation.unread, false);
});

test('archive is per user and a new message unarchives it', async () => {
  const { ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id], { content: 'hi' })).json.conversation.id;
  const listIds = async (c: Client, q = '') => (await c.get(`/workspaces/${ws.id}/conversations${q}`)).json.conversations.map((x: { id: number }) => x.id);

  assert.equal((await bob.client.post(`/conversations/${id}/archive`)).json.conversation.archived, true);
  assert.deepEqual(await listIds(bob.client), []);
  assert.deepEqual(await listIds(bob.client, '?archived=1'), [id]);
  assert.deepEqual(await listIds(bob.client, '?archived=all'), [id]);
  assert.deepEqual(await listIds(ann.client), [id]);

  const events: { ids: number[]; type: string }[] = [];
  const publish = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, ev) => {
    events.push({ ids: [...ids], type: ev.type });
    publish(ids, ev);
  };
  await ann.client.post(`/conversations/${id}/messages`, { content: 'ping' });
  assert.deepEqual(await listIds(bob.client), [id]);
  assert.ok(events.some((e) => e.type === 'conversation.updated' && e.ids.includes(bob.user.id)));

  await bob.client.post(`/conversations/${id}/archive`);
  await bob.client.post(`/conversations/${id}/messages`, { content: 'mine' });
  assert.deepEqual(await listIds(bob.client), [id]);
  assert.equal((await bob.client.post(`/conversations/${id}/unarchive`)).json.conversation.archived, false);
});

test('mute is per user', async () => {
  const { ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  assert.equal((await bob.client.post(`/conversations/${id}/mute`, { until: 2000000000 })).json.conversation.mutedUntil, 2000000000);
  assert.equal((await ann.client.get(`/conversations/${id}`)).json.conversation.mutedUntil, null);
  assert.equal((await bob.client.post(`/conversations/${id}/mute`, { until: null })).json.conversation.mutedUntil, null);
  assert.equal((await bob.client.post(`/conversations/${id}/mute`, { until: -5 })).status, 400);
});

test('messages page by objIndex, in ascending order', async () => {
  const { ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  for (let i = 0; i < 6; i++) await ann.client.post(`/conversations/${id}/messages`, { content: `m${i}` });
  const texts = async (q: string) => (await bob.client.get(`/conversations/${id}/messages?${q}`)).json.messages.map((m: { content: string }) => m.content);
  assert.deepEqual(await texts('limit=2'), ['m4', 'm5']);
  assert.deepEqual(await texts('beforeObjIndex=4&limit=2'), ['m2', 'm3']);
  assert.deepEqual(await texts('afterObjIndex=3'), ['m4', 'm5']);
  assert.deepEqual(await texts('afterObjIndex=-1&limit=2'), ['m0', 'm1']);
  assert.deepEqual(await texts('afterObjIndex=1&beforeObjIndex=4'), ['m2', 'm3']);
  assert.equal((await bob.client.get(`/conversations/${id}/messages?limit=abc`)).status, 400);
});

test('edit is author-only, delete is author or admin member, deleted messages vanish', async () => {
  const { admin, adminUser, ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id, adminUser.id])).json.conversation.id;
  const posted = (await ann.client.post(`/conversations/${id}/messages`, { content: 'draft' })).json.message;
  assert.equal(posted.objIndex, 0);

  assert.equal((await bob.client.patch(`/messages/${posted.id}`, { content: 'hijack' })).status, 403);
  assert.equal((await admin.patch(`/messages/${posted.id}`, { content: 'hijack' })).status, 403);
  const edited = await ann.client.patch(`/messages/${posted.id}`, { content: 'final' });
  assert.equal(edited.json.message.content, 'final');
  assert.ok(edited.json.message.lastEditedAt);
  assert.equal((await ann.client.patch(`/messages/${posted.id}`, { content: '  ' })).status, 400);

  assert.equal((await bob.client.del(`/messages/${posted.id}`)).status, 403);
  assert.equal((await admin.del(`/messages/${posted.id}`)).status, 200);
  assert.equal((await ann.client.del(`/messages/${posted.id}`)).status, 404);
  assert.deepEqual((await bob.client.get(`/conversations/${id}/messages`)).json.messages, []);
  const row = t.db.prepare("SELECT count(*) AS n FROM search WHERE kind = 'message'").get() as { n: number };
  assert.equal(row.n, 0);
});

test('messages are indexed for search and reject empty bodies and bad attachments', async () => {
  const { admin, ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  await ann.client.post(`/conversations/${id}/messages`, { content: 'quarterly zebra review' });
  const hit = t.db.prepare("SELECT ref_id FROM search WHERE kind = 'message' AND search MATCH 'zebra'").all();
  assert.equal(hit.length, 1);

  assert.equal((await ann.client.post(`/conversations/${id}/messages`, { content: '   ' })).status, 400);
  const bad = (attachments: object[]) => ann.client.post(`/conversations/${id}/messages`, { content: 'x', attachments });
  assert.equal((await bad([{ url: 'javascript:alert(1)', fileName: 'x' }])).status, 400);
  assert.equal((await bad([{ fileId: 'nope' }])).status, 400);
  const link = await bad([{ url: 'https://example.com/a', fileName: 'a', title: 'A page' }]);
  assert.equal(link.status, 201);
  assert.equal(link.json.message.attachments[0].title, 'A page');

  const upload = new FormData();
  upload.set('workspaceId', String(ws.id));
  upload.set('file', new File(['hello'], 'note.txt', { type: 'text/plain' }));
  const file = await ann.client.req('POST', '/files', upload);
  assert.equal(file.status, 201);
  const withFile = await bad([{ fileId: file.json.fileId, fileName: 'forged.exe', size: 1 }]);
  assert.equal(withFile.json.message.attachments[0].fileName, 'note.txt');
});

test('messages record mentions for members only and push unread counts', async () => {
  const { ws, ann, bob, cy } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  const seen: { ids: number[]; type: string; data: any }[] = [];
  const publish = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, ev) => {
    seen.push({ ids: [...ids], type: ev.type, data: ev.data });
    publish(ids, ev);
  };
  const res = await ann.client.post(`/conversations/${id}/messages`, {
    content: `hi [Bob](mention://user/${bob.user.id}) and [Cy](mention://user/${cy.user.id})`,
  });
  assert.equal(res.status, 201);
  const rows = t.db.prepare("SELECT user_id FROM mentions WHERE target_type = 'message'").all() as { user_id: number }[];
  assert.deepEqual(rows.map((r) => r.user_id), [bob.user.id]);
  const unread = seen.find((e) => e.type === 'unread.updated' && e.ids.includes(bob.user.id));
  assert.equal(unread?.data.messages, 1);
});

test('message attachments are readable by conversation members only, and stop being readable after delete', async () => {
  const { ws, ann, bob, cy } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  const upload = new FormData();
  upload.set('workspaceId', String(ws.id));
  upload.set('file', new File(['payload'], 'plan.txt', { type: 'text/plain' }));
  const file = (await ann.client.req('POST', '/files', upload)).json;
  const fileUrl = `/files/${file.fileId}/plan.txt`;
  assert.equal((await bob.client.get(fileUrl)).status, 404);

  const posted = (await ann.client.post(`/conversations/${id}/messages`, { content: 'see file', attachments: [{ fileId: file.fileId }] })).json.message;
  assert.equal((await bob.client.get(fileUrl)).status, 200);
  assert.equal((await ann.client.get(fileUrl)).status, 200);
  assert.equal((await cy.client.get(fileUrl)).status, 404);
  assert.equal((await bob.client.post(`/conversations/${id}/messages`, { content: 'reuse', attachments: [{ fileId: file.fileId }] })).status, 201);
  assert.equal((await ann.client.patch(`/messages/${posted.id}`, { content: 'see file', attachments: [] })).status, 200);
  assert.equal((await ann.client.del(`/messages/${posted.id}`)).status, 200);

  const stray = new FormData();
  stray.set('workspaceId', String(ws.id));
  stray.set('file', new File(['x'], 'mine.txt', { type: 'text/plain' }));
  const mine = (await cy.client.req('POST', '/files', stray)).json;
  assert.equal((await ann.client.post(`/conversations/${id}/messages`, { content: 'steal', attachments: [{ fileId: mine.fileId }] })).status, 400);
});

test('realtime events reach only members', async () => {
  const { ws, ann, bob, cy } = await world();
  const seen: { ids: number[]; type: string }[] = [];
  const publish = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, ev) => {
    seen.push({ ids: [...ids], type: ev.type });
    publish(ids, ev);
  };
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  await ann.client.post(`/conversations/${id}/messages`, { content: 'hi' });
  const everyone = new Set(seen.flatMap((e) => e.ids));
  assert.deepEqual([...everyone].sort(), [ann.user.id, bob.user.id].sort());
  assert.ok(seen.some((e) => e.type === 'conversation.created'));
  assert.ok(seen.some((e) => e.type === 'message.created'));
  assert.ok(!everyone.has(cy.user.id));
});

test('members: add, remove, leave; guests only in conversations they were added to', async () => {
  const { ws, ann, bob, cy, guest } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  await ann.client.post(`/conversations/${id}/messages`, { content: 'before cy' });

  assert.equal((await cy.client.get(`/conversations/${id}`)).status, 404);
  const added = await bob.client.post(`/conversations/${id}/users`, { userIds: [cy.user.id, guest.user.id, cy.user.id] });
  assert.equal(added.json.conversation.userIds.length, 4);
  const cyView = (await cy.client.get(`/conversations/${id}`)).json.conversation;
  assert.equal(cyView.unread, false);
  const cyMessages = (await cy.client.get(`/conversations/${id}/messages`)).json.messages;
  assert.equal(cyMessages.filter((m: any) => !m.systemMessage).length, 1);
  assert.equal(cyMessages.filter((m: any) => m.systemMessage?.type === 'USER_ADDED').length, 2);
  assert.equal((await guest.client.post(`/conversations/${id}/messages`, { content: 'hello from guest' })).status, 201);
  assert.equal((await guest.client.post(`/conversations/${id}/users`, { userIds: [cy.user.id] })).status, 403);
  assert.equal((await guest.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [ann.user.id] })).status, 403);
  assert.equal((await bob.client.post(`/conversations/${id}/users`, { userIds: [9999] })).status, 400);

  assert.equal((await bob.client.del(`/conversations/${id}/users/${cy.user.id}`)).status, 403);
  assert.equal((await ann.client.del(`/conversations/${id}/users/${cy.user.id}`)).status, 200);
  assert.equal((await cy.client.get(`/conversations/${id}`)).status, 404);
  assert.equal((await cy.client.get(`/conversations/${id}/messages`)).status, 404);
  assert.equal((await bob.client.del(`/conversations/${id}/users/${bob.user.id}`)).status, 200);
  assert.equal((await bob.client.get(`/conversations/${id}`)).status, 404);
  assert.equal((await ann.client.del(`/conversations/${id}/users/${cy.user.id}`)).status, 404);
});

test('a removed workspace member loses access to their conversations', async () => {
  const { admin, ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  assert.equal((await admin.del(`/workspaces/${ws.id}/users/${bob.user.id}`)).status, 200);
  assert.equal((await bob.client.get(`/conversations/${id}`)).status, 404);
  assert.deepEqual((await ann.client.get(`/conversations/${id}`)).json.conversation.userIds.length, 2);
});

test('title can be renamed by a member', async () => {
  const { ws, ann, bob } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  assert.equal((await bob.client.patch(`/conversations/${id}`, { title: 'Plans' })).json.conversation.title, 'Plans');
  assert.equal((await bob.client.patch(`/conversations/${id}`, { title: '' })).json.conversation.title, null);
});

async function slowPost(client: Client, url: string, json: object, whileBodyPending: () => void) {
  const text = JSON.stringify(json);
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(enc.encode(text.slice(0, 4)));
      await new Promise((r) => setTimeout(r, 40));
      whileBodyPending();
      ctrl.enqueue(enc.encode(text.slice(4)));
      ctrl.close();
    },
  });
  const res = await t.app.request(`/api/v1${url}`, {
    method: 'POST',
    headers: { cookie: client.cookie!, 'x-requested-with': 'hidoki', 'content-type': 'application/json' },
    body,
    duplex: 'half',
  } as RequestInit);
  return res.status;
}

test('access is checked after the body is read: a member removed mid-request cannot add users or post', async () => {
  const { ws, ann, bob, cy } = await world();
  const id = (await open(ann.client, ws.id, [bob.user.id], { content: 'history' })).json.conversation.id;
  const revoke = () => t.db.prepare('DELETE FROM conversation_users WHERE conversation_id = ? AND user_id = ?').run(id, bob.user.id);

  assert.equal(await slowPost(bob.client, `/conversations/${id}/users`, { userIds: [cy.user.id] }, revoke), 404);
  assert.equal((await cy.client.get(`/conversations/${id}`)).status, 404);

  t.db.prepare('INSERT INTO conversation_users (conversation_id, user_id) VALUES (?, ?)').run(id, bob.user.id);
  assert.equal(await slowPost(bob.client, `/conversations/${id}/messages`, { content: 'too late' }, revoke), 404);
  const texts = (await ann.client.get(`/conversations/${id}/messages`)).json.messages.map((m: { content: string }) => m.content);
  assert.deepEqual(texts, ['history']);
});

test('group mentions in messages reach current members of the group only', async () => {
  const { admin, ws, ann, bob, cy } = await world();
  const group = (await admin.post(`/workspaces/${ws.id}/groups`, { name: 'Design', userIds: [bob.user.id, cy.user.id] })).json.group;
  const id = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  await ann.client.post(`/conversations/${id}/messages`, { content: `ping [Design](mention://group/${group.id})` });
  const rows = t.db.prepare("SELECT user_id FROM mentions WHERE target_type = 'message'").all() as { user_id: number }[];
  assert.deepEqual(rows.map((r) => r.user_id), [bob.user.id]);
});

test('conversation snippets carry the last message attachments', async () => {
  const { ws, ann, bob } = await world();
  const conv = (await open(ann.client, ws.id, [bob.user.id])).json.conversation;
  assert.deepEqual(conv.snippetAttachments, []);
  const res = await ann.client.post(`/conversations/${conv.id}/messages`, { content: '', attachments: [{ url: 'https://example.com/a.png', fileName: 'a.png', mime: 'image/png' }] });
  assert.equal(res.status, 201);
  const got = (await bob.client.get(`/conversations/${conv.id}`)).json.conversation;
  assert.deepEqual(got.snippetAttachments, [{ fileName: 'a.png', mime: 'image/png' }]);
});

test('kind comes from the member count and follows adds and removes', async () => {
  const { ws, ann, bob, cy } = await world();
  const seen: { type: string; kind?: string }[] = [];
  const publish = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, ev) => {
    seen.push({ type: ev.type, kind: (ev as { data?: { kind?: string } }).data?.kind });
    publish(ids, ev);
  };
  const conv = (await open(ann.client, ws.id, [bob.user.id])).json.conversation;
  assert.equal(conv.kind, 'direct');
  assert.equal((await open(ann.client, ws.id, [bob.user.id, cy.user.id])).json.conversation.kind, 'group');

  const added = await ann.client.post(`/conversations/${conv.id}/users`, { userIds: [cy.user.id] });
  assert.equal(added.json.conversation.kind, 'group');
  assert.equal((await bob.client.get(`/conversations/${conv.id}`)).json.conversation.kind, 'group');
  assert.equal(seen.filter((e) => e.type === 'conversation.updated').at(-1)?.kind, 'group');

  assert.equal((await ann.client.del(`/conversations/${conv.id}/users/${cy.user.id}`)).status, 200);
  assert.equal((await ann.client.get(`/conversations/${conv.id}`)).json.conversation.kind, 'direct');
  assert.equal(seen.filter((e) => e.type === 'conversation.updated').at(-1)?.kind, 'direct');

  assert.equal((await bob.client.del(`/conversations/${conv.id}/users/${bob.user.id}`)).status, 200);
  assert.equal((await ann.client.get(`/conversations/${conv.id}`)).json.conversation.kind, 'self');
});

test('the list filters by kind, and a bad kind is a 400', async () => {
  const { ws, ann, bob, cy } = await world();
  const direct = (await open(ann.client, ws.id, [bob.user.id])).json.conversation.id;
  const group = (await open(ann.client, ws.id, [bob.user.id, cy.user.id])).json.conversation.id;
  const note = (await open(ann.client, ws.id, [cy.user.id])).json.conversation.id;
  assert.equal((await ann.client.del(`/conversations/${note}/users/${cy.user.id}`)).status, 200);

  const ids = async (query: string) =>
    (await ann.client.get(`/workspaces/${ws.id}/conversations${query}`)).json.conversations.map((c: { id: number }) => c.id).sort();
  assert.deepEqual(await ids('?kind=group'), [group]);
  assert.deepEqual(await ids('?kind=direct,self'), [direct, note].sort());
  assert.deepEqual(await ids('?kind=self'), [note]);
  assert.deepEqual(await ids(''), [direct, group, note].sort());
  assert.equal((await ann.client.get(`/workspaces/${ws.id}/conversations?kind=dm`)).status, 400);
  assert.equal((await ann.client.get(`/workspaces/${ws.id}/conversations?kind=group,`)).status, 200);
});
