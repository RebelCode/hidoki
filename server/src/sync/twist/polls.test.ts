import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run } from '../../db/db.ts';
import { syncPair } from './testkit.ts';

// Posts with a poll, both ways, and Twist integration posts in an alerts channel. Fake Twist only.

const POLL = 'Poll: Which day?\n- Tuesday\n- Friday';
const twistId = (p: any, kind: string, local: number) =>
  one<any>(p.a.db, 'SELECT source_id FROM import_id_map WHERE kind = ? AND local_id = ?', kind, local)?.source_id as number;
const localId = (p: any, kind: string, source: number) =>
  one<any>(p.a.db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND source_id = ?', kind, source)?.local_id as number;

async function pairWithUpdates() {
  const updates: string[] = [];
  const p: any = await syncPair({ hook: async (path: string, _init: unknown, send: () => Promise<Response>) => {
    if (/\/(threads|comments|conversation_messages)\/update$/.test(path)) updates.push(path);
    return send();
  } });
  const sweep = async () => {
    p.engine.options.sweepEvery = 1;
    const r = await p.cycle();
    p.engine.options.sweepEvery = 1000;
    assert.equal(r.ok, true, r.error);
  };
  return { p, updates, sweep };
}

test('a poll reaches Twist in the text of its post, and an edit made in Twist updates the words here without coming back', async () => {
  const { p, updates, sweep } = await pairWithUpdates();
  const poll = { question: 'Which day?', options: ['Tuesday', 'Friday'] };
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Offsite', content: 'Pick a day', poll })).json.thread;
  const comment = (await p.A.admin.post(`/threads/${thread.id}/comments`, { content: 'Or here', poll })).json.comment;
  await sweep();
  const rows = [
    { kind: 'thread', table: 'threads', path: 'threads/update', local: thread.id as number, text: 'Pick a day' },
    { kind: 'comment', table: 'comments', path: 'comments/update', local: comment.id as number, text: 'Or here' },
  ].map((r) => ({ ...r, remote: twistId(p, r.kind, r.local) }));
  const there = (r: any) => one<any>(p.b.db, `SELECT content FROM ${r.table} WHERE id = ?`, r.remote).content as string;
  const here = (r: any) => {
    const x = one<any>(p.a.db, `SELECT content, parts FROM ${r.table} WHERE id = ?`, r.local);
    return { content: x.content as string, parts: JSON.parse(x.parts) as any[] };
  };
  const pollIds = rows.map((r) => here(r).parts.find((x) => x.type === 'poll').pollId);
  for (const r of rows) assert.ok(r.remote && there(r).endsWith(`${r.text}\n\n${POLL}`), `Twist has the poll: ${there(r)}`);

  const cases: [remote: string, text: string][] = [
    [`Pick another\n\n${POLL}`, 'Pick another'],
    ['Only words now', 'Only words now'],
    ['Changed there\n\nPoll: Which day?\n- Tuesday\n- Sunday', 'Changed there'],
    [POLL, ''],
  ];
  for (const [remote, text] of cases) {
    updates.length = 0;
    for (const r of rows) {
      const res = await p.twist(r.path, { id: r.remote, content: remote });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      // Two edits in the same second look like one; Twist's own clock moves on.
      run(p.b.db, `UPDATE ${r.table} SET last_edited_at = coalesce(last_edited_at, 0) + ? WHERE id = ?`, cases.findIndex((c) => c[0] === remote) + 1, r.remote);
    }
    await sweep();
    await sweep();
    rows.forEach((r, i) => {
      const x = here(r);
      assert.equal(x.content, text ? `${text}\n\n${POLL}` : POLL);
      assert.deepEqual(x.parts.map((q) => q.type), ['poll'], 'one poll, and the old words are gone');
      assert.equal(x.parts[0].text ?? '', text);
      assert.equal(x.parts[0].pollId, pollIds[i], 'the same poll');
      assert.equal(there(r), remote, 'Twist keeps what was written there');
    });
    assert.deepEqual(updates, [], 'nothing is sent back');
    assert.equal(all(p.a.db, "SELECT 1 FROM twist_outbox WHERE op = 'update'").length, 0);
  }
  p.cleanup();
});

test('a Twist integration post in an alerts channel stays out of the Inbox; a post by the same person without a mask does not', async () => {
  // Twist marks an integration's post in system_message; the fake has no such field, so it's added to the answers.
  const masked = (o: any): any => {
    if (Array.isArray(o)) return o.map(masked);
    if (!o || typeof o !== 'object') return o;
    const out: any = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, masked(v)]));
    return /^(Build|Deployed)/.test(o.title ?? o.content ?? '') ? { ...out, system_message: { mask_type: 'integration', poster: 'GitHub' } } : out;
  };
  const p: any = await syncPair({ hook: async (_path: string, _init: unknown, send: () => Promise<Response>) => {
    const res = await send();
    const text = await res.text();
    return new Response(text.startsWith('{') || text.startsWith('[') ? JSON.stringify(masked(JSON.parse(text))) : text, { status: res.status, headers: res.headers });
  } });
  run(p.a.db, 'UPDATE channels SET alerts = 1 WHERE id = ?', p.chA.id);
  const add = async (title: string, content: string) =>
    (await p.twist('threads/add', { channel_id: p.chB.id, title, content, recipients: [p.benB.user.id] })).json.id as number;
  const auto = await add('Build 41 passed', 'All green');
  const loud = await add('Build 42 failed', `Look [Ben](twist-mention://${p.benB.user.id})`);
  const person = await add('Who is on call?', 'Anyone?');
  await p.cycle();
  const mask = one<any>(p.a.db, 'SELECT mask FROM threads WHERE id = ?', localId(p, 'thread', auto))?.mask;
  assert.equal(mask && JSON.parse(mask).name, 'GitHub', 'control: the integration name came over');
  const inbox = (id: number) => one<any>(p.a.db, 'SELECT in_inbox FROM thread_user_state WHERE thread_id = ? AND user_id = ?', localId(p, 'thread', id), p.benA.user.id)?.in_inbox ?? 0;
  assert.equal(inbox(auto), 0);
  assert.equal(inbox(loud), 1, 'a mention still gets through');
  assert.equal(inbox(person), 1);

  const reply = (await p.twist('comments/add', { thread_id: auto, content: 'Deployed', recipients: [p.benB.user.id] })).json;
  p.engine.options.sweepEvery = 1;
  await p.cycle();
  assert.ok(localId(p, 'comment', reply.id), 'control: the reply synced');
  assert.equal(inbox(auto), 0, 'an integration reply too');
  p.cleanup();
});
