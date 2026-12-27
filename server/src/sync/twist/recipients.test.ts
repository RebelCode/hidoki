import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncPair } from './testkit.ts';

// Who Twist is told to notify about a comment written here. Fake Twist only.

test('a comment always tells Twist who to notify, and one that notifies nobody sends an empty list', async () => {
  const sent = new Map<string, any>();
  const p: any = await syncPair({ hook: async (path: string, init: RequestInit | undefined, send: () => Promise<Response>) => {
    if (path.endsWith('/comments/add')) {
      const body = JSON.parse(String(init?.body));
      sent.set(body.content.replace(/ .*/s, ''), body);
    }
    return send();
  } });
  const thread = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'Plan', content: 'x', recipients: [p.benA.user.id] })).json.thread;
  const say = async (content: string, more: object = {}) => {
    const res = await p.A.admin.post(`/threads/${thread.id}/comments`, { content, ...more });
    assert.ok(res.json.comment, JSON.stringify(res.json));
  };
  // "Nobody" in the composer: the author alone.
  await say('nobody', { recipients: [p.A.user.id] });
  await say(`mention [Ben](mention://user/${p.benA.user.id})`, { recipients: [p.A.user.id] });
  await say('ben', { recipients: [p.benA.user.id] });
  await p.cycle();
  await p.cycle();
  assert.equal(sent.size, 3, 'control: all three were sent');
  assert.deepEqual(sent.get('nobody').recipients, []);
  assert.deepEqual(sent.get('mention').recipients, [p.benB.user.id]);
  assert.deepEqual(sent.get('ben').recipients, [p.benB.user.id]);
  p.cleanup();
});
