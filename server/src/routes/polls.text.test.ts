import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one } from '../db/db.ts';
import { partsFallback, readParts, type Part } from '../services/parts.ts';
import { keepPollOnEdit, stripPollText } from '../services/polls.ts';
import { capture, comment, world } from './threads.testkit.ts';

// A post's poll also reads as text: in its content, for Twist, search, notifications and exports,
// and in the iPhone and Mac apps released before polls, which draw the parts they know, skip the
// rest, and draw the content only when they know none of them.

let t: ReturnType<typeof makeApiApp>;
beforeEach(() => (t = makeApiApp()));
afterEach(() => t.cleanup());

const POLL = { question: 'Which day?', options: ['Tuesday', 'Friday'] };
const TEXT = 'Poll: Which day?\n- Tuesday\n- Friday';
type Post = { id: number; content: string; parts: Part[] };

const RELEASED = ['text', 'tool_call', 'citation', 'card', 'actions', 'approval'];
function releasedApp(p: Post): string {
  const known = p.parts.filter((x) => RELEASED.includes(x.type));
  return known.length ? partsFallback(known) : p.content;
}
// What an app that knows polls draws as text beside the poll's card.
const besideCard = (p: Post) => p.parts.map((x) => (x.type === 'poll' ? x.text ?? '' : partsFallback([x]))).filter(Boolean).join('\n\n');
const count = (s: string, part: string) => s.split(part).length - 1;

function assertPoll(p: Post, text: string) {
  const whole = text ? `${text}\n\n${TEXT}` : TEXT;
  assert.equal(p.content, whole, 'the content is the text and then the poll');
  assert.equal(releasedApp(p), whole, 'the released apps show both, once');
  assert.equal(p.parts.filter((x) => x.type === 'poll').length, 1);
  assert.equal(besideCard(p), text, 'an app with polls shows the text and the card, not the poll twice');
}

test('a poll posted with text is in the content of a thread, a comment and a message, once', async () => {
  const w = await world(t as any);
  const th = (await w.admin.post(`/channels/${w.pub}/threads`, { title: 'Offsite', content: 'Pick a day', poll: POLL })).json.thread as Post;
  assertPoll(th, 'Pick a day');
  assertPoll((await comment(w.bob, th.id, { content: 'Or here', poll: POLL })) as any, 'Or here');
  assertPoll((await comment(w.bob, th.id, { content: '', poll: POLL })) as any, '');
  const dm = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  const msg = await w.admin.post(`/conversations/${dm.json.conversation.id}/messages`, { content: 'When?', poll: POLL });
  assertPoll(msg.json.message, 'When?');
});

test("edits keep one poll text: the text changed, the whole content sent back, the poll's lines changed or deleted", async () => {
  const w = await world(t as any);
  const th = (await w.admin.post(`/channels/${w.pub}/threads`, { title: 'Offsite', content: 'Pick a day', poll: POLL })).json.thread as Post;
  const save = async (body: Record<string, unknown>) => {
    const res = await w.admin.patch(`/threads/${th.id}`, body);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.thread as Post;
  };
  assertPoll(await save({ content: 'Pick one' }), 'Pick one');
  assertPoll(await save({ content: `Pick two\n\n${TEXT}` }), 'Pick two');
  assertPoll(await save({ content: `Pick two\n\n${TEXT}` }), 'Pick two');
  assertPoll(await save({ content: 'Pick three\n\nPoll: Which day?\n- Tuesday\n- Sunday' }), 'Pick three');
  assertPoll(await save({ content: `Before\n\n${TEXT}\n\nAfter` }), 'Before\n\n\nAfter');
  assertPoll(await save({ title: 'New title', content: TEXT }), '');
  assertPoll(await save({ parts: [{ type: 'text', markdown: 'From parts' }] }), 'From parts');
  assertPoll(await save({ content: 'Both', parts: [{ type: 'text', markdown: 'Both' }] }), 'Both');
  assertPoll(await save({ title: 'Only the title' }), 'Both');
});

test('text that only looks like a poll stays, and a poll reformatted elsewhere is still recognised', () => {
  const others = ['Poll: Something else?\n- Red\n- Blue', 'We ran a poll: Which day?', '- Tuesday\n- Friday', '    indented code\n'];
  for (const text of others) assert.equal(stripPollText(text, POLL), text);
  for (const same of ['Poll: Which day?\n\n* Tuesday\n* Friday', 'Poll:  Which day?\r\n- Tuesday\r\n- Friday', 'Poll: Which day?\n\n- Tuesday\n\n- Friday', 'Poll: What day?\n- Tuesday\n- Friday']) {
    assert.equal(stripPollText(`Hi\n\n${same}\n\nBye`, POLL).replace(/\s+/g, ' '), 'Hi Bye', same);
  }
  assert.equal(stripPollText(`${TEXT}\n\n- my own list`, POLL), '- my own list');
  const mention = { question: 'Lunch with [Ann](mention://user/3)?', options: ['Yes', 'No'] };
  assert.equal(stripPollText('Hi\n\nPoll: Lunch with Ann?\n- Yes\n- No', mention), 'Hi', 'a mention Twist has no person for');
});

test("an agent's cards stay cards beside the poll, and their content has the poll", () => {
  const card: Part = { type: 'card', title: 'Offsite' };
  const poll: Part = { type: 'poll', pollId: 4, ...POLL };
  const stored = JSON.stringify([card, poll]);
  const kept = keepPollOnEdit(stored, { content: `**Offsite**\n\n${TEXT}` })!;
  assert.deepEqual(JSON.parse(kept.parts), [card, poll], 'sending the same text back changes nothing');
  const edited = keepPollOnEdit(stored, { content: 'New words' })!;
  assert.deepEqual(readParts(edited.parts)!.map((p) => p.type), ['text', 'card', 'poll']);
  assert.equal(edited.content, `New words\n\n${TEXT}`);
});

test('search, the thread list, notifications and the event carry the poll text; an anonymous poll names no voter in it', async () => {
  const w = await world(t as any);
  const events = capture(t as any);
  const res = await w.admin.post(`/channels/${w.pub}/threads`, {
    title: 'Offsite', content: 'Have your say', recipients: [w.ids.cara], poll: { question: 'Karaoke or bowling?', options: ['Karaoke', 'Bowling'], anonymous: true },
  });
  const th = res.json.thread as Post & { snippet: string };
  assert.equal(th.snippet, 'Have your say Poll: Karaoke or bowling? Karaoke Bowling');
  await new Promise((r) => setTimeout(r, 50));
  const push = events.sent.find((e) => e.event.type === 'notification' && e.userIds.includes(w.ids.cara));
  assert.match((push!.event.data as any).body, /Have your say Poll: Karaoke or bowling\?/);
  assert.equal(count((push!.event.data as any).body, 'Poll:'), 1);
  const found = await w.cara.get(`/workspaces/${w.ws}/search?q=bowling`);
  assert.ok(JSON.stringify(found.json).includes('bowling') || JSON.stringify(found.json).includes('Bowling'), JSON.stringify(found.json));

  const pollId = (th.parts.find((p) => p.type === 'poll') as { pollId: number }).pollId;
  const before = one<{ content: string; parts: string }>(t.db, 'SELECT content, parts FROM threads WHERE id = ?', th.id)!;
  const option = (await w.cara.get(`/polls/${pollId}`)).json.options[0].id;
  assert.equal((await w.cara.put(`/polls/${pollId}/votes`, { optionIds: [option] })).status, 200);
  assert.equal((await w.admin.post(`/polls/${pollId}/close`)).status, 200);
  const after = one<{ content: string; parts: string }>(t.db, 'SELECT content, parts FROM threads WHERE id = ?', th.id)!;
  assert.deepEqual({ ...after }, { ...before }, 'votes and closing never write into the post');
  assert.equal(after.content, 'Have your say\n\nPoll: Karaoke or bowling?\n- Karaoke\n- Bowling');
});
