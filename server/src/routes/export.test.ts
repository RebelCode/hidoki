import assert from 'node:assert/strict';
import { inflateRawSync, crc32 } from 'node:zlib';
import { afterEach, beforeEach, test } from 'node:test';
import { snapshotWorkspace } from '../services/export.ts';
import { linkFiles } from '../services/files.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

function unzip(buf: Buffer): Map<string, Buffer> {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'end of central directory present');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    assert.equal(buf.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(crc32(data) >>> 0, crc, `crc of ${name}`);
    out.set(name, data);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

const lines = (b: Buffer | undefined) => b!.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('admin export is a zip of JSONL tables and files scoped to one workspace', async () => {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const { client: member, user: memberUser } = await inviteUser(t, admin, ws.id, 'm@example.com');
  const other = (await admin.post('/workspaces', { name: 'Other' })).json.workspace;
  const otherChannel = (await admin.post(`/workspaces/${other.id}/channels`, { name: 'Elsewhere' })).json.channel;

  const thread = (id: number, wsId: number, channelId: number, title: string) => t.db.prepare(
    'INSERT INTO threads (id, workspace_id, channel_id, creator, title, content, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)',
  ).run(id, wsId, channelId, adminUser.id, title, 'body of ' + title);
  thread(1, ws.id, ws.defaultChannelId, 'Ours');
  thread(2, other.id, otherChannel.id, 'Theirs');
  t.db.prepare("INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (10, 1, ?, ?, ?, 'hi', 2, 1)")
    .run(ws.defaultChannelId, ws.id, memberUser.id);
  t.db.prepare("INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index) VALUES (11, 2, ?, ?, ?, 'secret', 2, 1)")
    .run(otherChannel.id, other.id, adminUser.id);
  t.db.prepare("INSERT INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES ('comment', 10, ?, '+1', 3), ('comment', 11, ?, 'x', 3)")
    .run(adminUser.id, adminUser.id);
  const conv = await admin.post(`/workspaces/${ws.id}/conversations`, { userIds: [memberUser.id] });
  assert.equal(conv.status, 201);

  const form = new FormData();
  form.append('workspaceId', String(ws.id));
  form.append('file', new Blob(['attachment bytes'], { type: 'text/plain' }), 'notes.txt');
  const up = (await admin.req('POST', '/files', form)).json;
  linkFiles(t.db, 'thread', 1, [up.fileId], adminUser.id);

  assert.equal((await member.req('GET', `/workspaces/${ws.id}/export`)).status, 403);
  const res = await admin.req('GET', `/workspaces/${ws.id}/export`);
  assert.equal(res.status, 200);
  assert.equal(res.res.headers.get('content-type'), 'application/zip');
  const zip = unzip(Buffer.from(await res.res.arrayBuffer()));

  const manifest = JSON.parse(zip.get('manifest.json')!.toString());
  assert.equal(manifest.version, 1);
  assert.equal(manifest.workspace.id, ws.id);
  for (const name of manifest.files) assert.ok(zip.has(name), name);

  assert.deepEqual(lines(zip.get('threads.jsonl')).map((r) => r.title), ['Ours']);
  assert.deepEqual(lines(zip.get('comments.jsonl')).map((r) => r.content), ['hi']);
  assert.deepEqual(lines(zip.get('reactions.jsonl')).map((r) => r.emoji), ['+1']);
  assert.deepEqual(lines(zip.get('channels.jsonl')).map((c) => c.name).sort(), ['General']);
  assert.equal(lines(zip.get('conversations.jsonl')).length, 1);
  const users = lines(zip.get('users.jsonl'));
  assert.deepEqual(users.map((u) => u.email).sort(), ['admin@example.com', 'm@example.com']);
  for (const u of users) assert.equal('passwordHash' in u, false);
  const files = lines(zip.get('files.jsonl'));
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].refs, [{ targetType: 'thread', targetId: 1 }]);
  assert.equal(zip.get(files[0].zipPath)!.toString(), 'attachment bytes');
  assert.equal(manifest.counts.threads, 1);

  const raw = [...zip.values()].map((b) => b.toString('utf8')).join('');
  assert.doesNotMatch(raw, /secret|Theirs|Elsewhere|scrypt\$/);
});

test('admin export holds only what the admin can read; the full snapshot (CLI only) holds everything', async () => {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const { client: ann, user: annUser } = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const { user: benUser } = await inviteUser(t, admin, ws.id, 'ben@example.com');

  const hidden = (await ann.post(`/workspaces/${ws.id}/channels`, { name: 'Ann and Ben', public: false, userIds: [benUser.id] })).json.channel;
  const mine = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Admins', public: false })).json.channel;
  const dm = await ann.post(`/workspaces/${ws.id}/conversations`, { userIds: [benUser.id] });
  assert.equal(dm.status, 201);
  const dmId = dm.json.conversation.id;
  const sentDm = await ann.post(`/conversations/${dmId}/messages`, { content: 'just between us' });
  assert.equal(sentDm.status, 201);

  const insert = (id: number, channelId: number, title: string) => t.db.prepare(
    'INSERT INTO threads (id, workspace_id, channel_id, creator, title, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)',
  ).run(id, ws.id, channelId, annUser.id, title);
  insert(50, hidden.id, 'Hidden plan');
  insert(51, mine.id, 'Admin plan');
  t.db.prepare('INSERT INTO thread_user_state (thread_id, user_id, in_inbox, updated_at) VALUES (51, ?, 1, 1), (51, ?, 1, 1)').run(adminUser.id, annUser.id);
  const form = new FormData();
  form.append('workspaceId', String(ws.id));
  form.append('file', new Blob(['hidden attachment']), 'hidden.txt');
  const up = (await ann.req('POST', '/files', form)).json;
  linkFiles(t.db, 'thread', 50, [up.fileId], annUser.id);

  const zip = unzip(Buffer.from(await (await admin.req('GET', `/workspaces/${ws.id}/export`)).res.arrayBuffer()));
  const manifest = JSON.parse(zip.get('manifest.json')!.toString());
  assert.equal(manifest.scope, 'member');
  assert.deepEqual(lines(zip.get('channels.jsonl')).map((c) => c.name).sort(), ['Admins', 'General']);
  assert.deepEqual(lines(zip.get('threads.jsonl')).map((r) => r.title), ['Admin plan']);
  assert.equal(lines(zip.get('conversations.jsonl')).length, 0);
  assert.equal(lines(zip.get('messages.jsonl')).length, 0);
  assert.equal(lines(zip.get('files.jsonl')).length, 0);
  assert.deepEqual(lines(zip.get('thread_states.jsonl')).map((s) => s.userId), [adminUser.id]);
  const raw = [...zip.values()].map((b) => b.toString('utf8')).join('');
  assert.doesNotMatch(raw, /Hidden plan|just between us|hidden attachment|Ann and Ben/);

  const full = snapshotWorkspace(t.db, ws.id, t.config.dataDir, 'full');
  assert.equal(full.manifest.scope, 'full');
  assert.equal(full.manifest.counts.threads, 2);
  assert.equal(full.manifest.counts.conversations, 1);
  assert.equal(full.manifest.counts.messages, 1);
  assert.equal(full.manifest.counts.files, 1);
  assert.equal(full.manifest.counts.thread_states, 2);
  assert.ok(full.entries.some((e) => e.name.endsWith('/hidden.txt')));
});

test('a per-viewer export redacts references to threads the viewer cannot see', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const { client: ann, user: annUser } = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const { user: benUser } = await inviteUser(t, admin, ws.id, 'ben@example.com');
  const hidden = (await ann.post(`/workspaces/${ws.id}/channels`, { name: 'Ann and Ben', public: false, userIds: [benUser.id] })).json.channel;
  const mine = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Admins', public: false })).json.channel;
  const thread = t.db.prepare('INSERT INTO threads (id, workspace_id, channel_id, creator, title, posted_at, last_updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)');
  thread.run(50, ws.id, hidden.id, annUser.id, 'Hidden plan');
  thread.run(51, ws.id, mine.id, annUser.id, 'Admin plan');
  thread.run(52, ws.id, mine.id, annUser.id, 'Other admin plan');
  const ref = (id: number, target: number, source: number, sourceChannel: number) => t.db.prepare(
    "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, system_message) VALUES (?, ?, ?, ?, ?, '', 1, ?, ?)",
  ).run(id, target, mine.id, ws.id, annUser.id, id, JSON.stringify({ type: 'REFERENCE', channelId: sourceChannel, threadId: source, commentId: null, initiatorId: annUser.id, initiatorName: 'ann', native: true }));
  ref(900, 51, 50, hidden.id);
  ref(901, 51, 52, mine.id);
  t.db.prepare(
    "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, system_message) VALUES (?, ?, ?, ?, ?, '', 1, ?, ?)",
  ).run(902, 51, mine.id, ws.id, annUser.id, 902, JSON.stringify({ type: 'THREAD_PINNED', initiator: annUser.id, initiatorId: annUser.id, initiatorName: 'ann', native: true, channelId: hidden.id, channelName: 'Ann and Ben' }));

  const zip = unzip(Buffer.from(await (await admin.req('GET', `/workspaces/${ws.id}/export`)).res.arrayBuffer()));
  const rows = new Map(lines(zip.get('comments.jsonl')).map((c) => [c.id, c.systemMessage]));
  assert.deepEqual(rows.get(900), { type: 'REFERENCE', native: true, redacted: true });
  const creators = new Map(lines(zip.get('comments.jsonl')).map((c) => [c.id, c.creator]));
  assert.equal(creators.get(900), null, 'a redacted reference hides its author');
  assert.equal(creators.get(901), annUser.id, 'control: a visible one keeps it');
  assert.deepEqual(rows.get(902), { type: 'THREAD_PINNED', initiator: annUser.id, initiatorId: annUser.id, initiatorName: 'ann', native: true, redacted: true });
  assert.equal(rows.get(901).threadId, 52, 'control: a visible source keeps its ids');
  assert.doesNotMatch(zip.get('comments.jsonl')!.toString(), /"threadId":50/);
});

test('exports carry polls, scheduled posts, templates and recurring threads, and never who voted in an anonymous poll', async () => {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const { client: member, user: memberUser } = await inviteUser(t, admin, ws.id, 'm@example.com');
  const hidden = (await member.post(`/workspaces/${ws.id}/channels`, { name: 'Members only', public: false })).json.channel;
  const post = async (channelId: number, poll: Record<string, unknown>, by = admin) => {
    const res = await by.post(`/channels/${channelId}/threads`, { title: 'Vote', content: 'Pick one', poll: { question: 'Which day?', options: ['Tue', 'Fri'], ...poll } });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return (res.json.thread.parts as { type: string; pollId: number }[]).find((p) => p.type === 'poll')!.pollId;
  };
  const named = await post(ws.defaultChannelId, {});
  const secret = await post(ws.defaultChannelId, { anonymous: true });
  const elsewhere = await post(hidden.id, {}, member);
  for (const id of [named, secret]) {
    const poll = (await member.get(`/polls/${id}`)).json;
    assert.equal((await member.put(`/polls/${id}/votes`, { optionIds: [poll.options[1].id] })).status, 200);
  }
  const sendAt = Math.floor(Date.now() / 1000) + 86_400;
  for (const [who, content] of [[admin, 'mine'], [member, 'theirs']] as const) {
    const res = await who.post(`/workspaces/${ws.id}/scheduled-posts`, { kind: 'thread', channelId: ws.defaultChannelId, title: 'Later', content, sendAt });
    assert.equal(res.status, 201, JSON.stringify(res.json));
  }
  const rule = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' };
  for (const [who, channelId] of [[admin, ws.defaultChannelId], [member, hidden.id]] as const) {
    assert.equal((await who.post(`/channels/${channelId}/templates`, { name: 'Check-in', title: 'Check-in {date}', content: 'Wins:' })).status, 201);
    const res = await who.post(`/channels/${channelId}/recurring-threads`, { title: 'Check-in {date}', content: 'Wins:', rule, timezone: 'Europe/London', startsAt: sendAt });
    assert.equal(res.status, 201, JSON.stringify(res.json));
  }

  const read = async (scope: { viewerId: number } | 'full') => {
    const { manifest, entries } = snapshotWorkspace(t.db, ws.id, t.config.dataDir, scope);
    const rows = (name: string) => lines(entries.find((e) => e.name === `${name}.jsonl`)!.data as Buffer);
    return { manifest, rows };
  };
  const mine = await read({ viewerId: adminUser.id });
  const polls = mine.rows('polls');
  assert.deepEqual(polls.map((p) => p.id), [named, secret], 'only polls on posts in the export');
  assert.deepEqual(polls[0].options.map((o: any) => [o.label, o.count, o.voterIds]), [['Tue', 0, []], ['Fri', 1, [memberUser.id]]]);
  assert.deepEqual(polls[1].options.map((o: any) => [o.label, o.count, 'voterIds' in o]), [['Tue', 0, false], ['Fri', 1, false]]);
  assert.deepEqual(mine.rows('scheduled_posts').map((s) => s.content), ['mine']);
  assert.deepEqual(mine.rows('thread_templates').map((r) => r.channelId), [ws.defaultChannelId]);
  assert.deepEqual(mine.rows('recurring_threads').map((r) => [r.channelId, r.rule]), [[ws.defaultChannelId, rule]]);

  const full = await read('full');
  const counts = full.manifest.counts as Record<string, number>;
  assert.deepEqual([counts.polls, counts.scheduled_posts, counts.thread_templates, counts.recurring_threads], [3, 2, 2, 2]);
  const all = full.rows('polls');
  assert.equal(all.find((p) => p.id === elsewhere)!.options.length, 2);
  assert.ok(all.find((p) => p.id === secret)!.options.every((o: any) => !('voterIds' in o)), 'a full export hides anonymous voters too');
});

test('exports carry channel icons, logos, alerts, notification levels, the accent and link previews', async () => {
  const { admin, user, workspace: ws } = await setupAdmin(t);
  assert.equal((await admin.patch('/workspaces/' + ws.id, { accent: 'teal', linkPreviews: false })).status, 200);
  const ch = (await admin.post('/workspaces/' + ws.id + '/channels', { name: 'Deploys' })).json.channel;
  const symbol = { kind: 'emoji', emoji: '🚀' };
  assert.equal((await admin.patch('/channels/' + ch.id, { symbol, alerts: true })).status, 200);
  t.db.prepare("UPDATE channel_members SET notify = 'none' WHERE channel_id = ? AND user_id = ?").run(ch.id, user.id);
  const made = await admin.post('/channels/' + ch.id + '/threads', { title: 'T', content: 'hello' });
  assert.equal(made.status, 201);
  const preview = { url: 'https://example.com/', title: 'Example' };
  t.db.prepare('UPDATE threads SET link_preview = ? WHERE id = ?').run(JSON.stringify(preview), made.json.thread.id);

  for (const scope of ['full', { viewerId: user.id }] as const) {
    const { manifest, entries } = snapshotWorkspace(t.db, ws.id, t.config.dataDir, scope);
    const rows = (name: string) => lines(entries.find((e) => e.name === name + '.jsonl')!.data as Buffer);
    assert.equal(manifest.workspace.accent, 'teal');
    assert.equal(manifest.workspace.linkPreviews, false);
    const row = rows('channels').find((c) => c.id === ch.id);
    assert.deepEqual([row.symbol, row.alerts, row.logoFileId], [symbol, true, null]);
    assert.equal(row.members.find((m: any) => m.userId === user.id).notify, 'none');
    assert.deepEqual(rows('threads').find((r) => r.id === made.json.thread.id).linkPreview, preview);
  }
});
