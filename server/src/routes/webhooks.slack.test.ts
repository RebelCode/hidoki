import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one } from '../db/db.ts';
import { PLUGIN_POSTS } from '../services/slack-posts.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { newThread, world } from './threads.testkit.ts';

// Slack's format through an incoming webhook: what is posted, and the answers a sender made for Slack looks for.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

async function hooked(target: 'channel' | 'conversation' = 'channel') {
  const w = await world(t);
  const place = target === 'channel' ? { channelId: w.pub }
    : { conversationId: (await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] })).json.conversation.id as number };
  const made = await w.admin.post(`/workspaces/${w.ws}/webhooks/incoming`, { name: 'Site', ...place });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const send = async (body: string | URLSearchParams | FormData, type?: string) => {
    const res = await t.app.request(`/api/v1/hooks/${made.json.token}`, { method: 'POST', body, headers: type ? { 'content-type': type } : {} });
    return { status: res.status, type: res.headers.get('content-type') ?? '', text: await res.text() };
  };
  const json = (message: unknown) => send(JSON.stringify(message), 'application/json');
  const threads = () => all<{ title: string; content: string }>(t.db, 'SELECT title, content FROM threads WHERE creator = ? ORDER BY id', made.json.webhook.userId);
  const messages = () => all<{ content: string }>(t.db, 'SELECT content FROM conversation_messages WHERE creator = ? ORDER BY id', made.json.webhook.userId).map((m) => m.content);
  return { w, place, hook: made.json.webhook, send, json, threads, messages };
}

const ok = { status: 200, text: 'ok' };
const answer = ({ status, text, type }: { status: number; text: string; type: string }) => {
  assert.match(type, /^text\/plain/);
  return { status, text };
};

const EXPECTED: Record<string, { title: string; content: string }> = {
  stream: {
    title: '"Summer sale" page updated',
    content: `[Ann Baker](https://shop.example/wp-admin/admin.php?page=wp_stream&user_id=3)

**["Summer sale" page updated](https://shop.example/wp-admin/admin.php?page=wp_stream&object_id=42&context=page)**

**IP Address:** Not recorded
**Connector:** posts
**Context:** page
**Action:** updated
**Edit Page:** [https://shop.example/wp-admin/post.php?post=42&action=edit](https://shop.example/wp-admin/post.php?post=42&action=edit)
**Edit Alert:** [https://shop.example/wp-admin/edit.php?post_type=wp_stream_alerts#post-9](https://shop.example/wp-admin/edit.php?post_type=wp_stream_alerts#post-9)

Example Shop`,
  },
  dorzkiOrder: {
    title: 'There is a new order on Example Shop!',
    content: `:shopping_bags: There is a new order on **[Example Shop](https://shop.example/)**!

**Order ID:** 1042
**Order Status:** Processing
**Order Total:** €49.00
**Paid Via:** Card

**Product Name:** Mug_blue **x2**
**Product Total:** €49.00`,
  },
  dorzkiComment: {
    title: 'A new comment has been posted on Hello!',
    content: `:speech_balloon: A new comment has been posted on **[Hello](https://shop.example/hello)**!

**Comment Author:** Eve @channel

**Author Email:** eve@example.com

**Comment Content:**
\\# Hello
@here \\[Bob\\](mention\\://user/1) !\\[\\]([https://evil.example/x.png](https://evil.example/x.png))
\\<b\\>Bold\\</b\\>`,
  },
  slackComment: {
    title: 'New comment by Ann on Hello world (pending)',
    content: `[New comment](https://blog.example/wp-admin/comment.php?c=7&action=editcomment) by **Ann** on **[Hello world](https://blog.example/hello)** (_pending_)

> Great post, 5 \\* 3 = 15`,
  },
  fluentSmtp: {
    title: 'Your site could not send an email',
    content: `**Website URL:**
[https://shop.example](https://shop.example/)

**Email Service:**
SMTP

**To Email Address:**
ann@example.com

**Email Subject:**
Sales & offers \\<July\\>

**Error Message:**

\`\`\`
SMTP connect() failed: 535 <auth_error>
\`\`\``,
  },
  siteReviews: {
    title: 'New 4-star review',
    content: `**Lovely mugs**
★★★★☆

Review of [Blue mug](https://shop.example/mug)

Arrived fast.
@U1 - see \\[here\\](mention\\://user/1)

**Name:** Bob
**Email:** bob@example.com
**IP Address:** Not recorded

[Approve Review](https://shop.example/wp-admin/?approve=5) · [Edit Review](https://shop.example/wp-admin/post.php?post=5&action=edit)`,
  },
  fluentForms: {
    title: 'New submission on Contact',
    content: `**[New submission on Contact](https://shop.example/wp-admin/admin.php?page=fluent_forms&form_id=1&route=entries#/entries/12)**

**Your name:** Cara

**Message:**
Is it \\<b\\>open\\</b\\> today?
Thanks

fluentform`,
  },
};

test('what WordPress plugins send arrives readable', async () => {
  const { send, json, threads } = await hooked();
  assert.deepEqual(Object.keys(PLUGIN_POSTS), Object.keys(EXPECTED));
  for (const { form, message } of Object.values(PLUGIN_POSTS)) {
    assert.deepEqual(answer(form ? await send(new URLSearchParams({ payload: JSON.stringify(message) })) : await json(message)), ok);
  }
  assert.deepEqual(threads().map((row) => ({ ...row })), Object.values(EXPECTED));
});

test('a multipart form and JSON sent without its type are read too', async () => {
  const { send, threads } = await hooked();
  const form = new FormData();
  form.set('payload', '{"text":"one"}');
  assert.deepEqual(answer(await send(form)), ok);
  assert.deepEqual(answer(await send('{"text":"two"}', 'application/x-www-form-urlencoded')), ok);
  assert.deepEqual(threads().map((row) => row.title), ['one', 'two']);
});

test('a conversation webhook posts the whole message, heading included', async () => {
  const { json, messages } = await hooked('conversation');
  assert.deepEqual(answer(await json({ blocks: [{ type: 'header', text: { type: 'plain_text', text: 'Down' } }, { type: 'section', text: { type: 'mrkdwn', text: '*api*' } }] })), ok);
  assert.deepEqual(messages(), ['**Down**\n\n**api**']);
});

test('a post with only a picture is titled with the webhook’s name', async () => {
  const { json, threads } = await hooked();
  assert.deepEqual(answer(await json({ blocks: [{ type: 'image', image_url: 'https://example.com/a.png' }] })), ok);
  assert.deepEqual({ ...threads()[0] }, { title: 'Site', content: '![](https://example.com/a.png)' });
});

test('the name, picture, channel and thread a message asks for are left out', async () => {
  const { w, json, threads, hook } = await hooked();
  const thread = await newThread(w.admin, w.pub);
  assert.deepEqual(answer(await json({ text: 'a', username: 'Ada Admin', icon_url: 'https://example.com/x.png', channel: '#private', thread_ts: '1.2', threadId: thread.id })), ok);
  assert.equal(threads().length, 1);
  const row = one<{ mask: string; channel_id: number }>(t.db, 'SELECT mask, channel_id FROM threads WHERE creator = ?', hook.userId)!;
  assert.deepEqual([JSON.parse(row.mask), row.channel_id], [{ name: 'Site', avatarUrl: null }, w.pub]);
});

test('content makes a body Hidoki’s own, whatever else it has', async () => {
  const { json, send, threads } = await hooked();
  const own = await json({ title: 'Own', content: '*as* <https://example.com|is>', text: 'no', attachments: [{ text: 'no' }] });
  assert.equal(own.status, 201);
  assert.match(own.type, /^application\/json/);
  assert.deepEqual({ ...threads()[0] }, { title: 'Own', content: '*as* <https://example.com|is>' });
  const code = async (res: Promise<{ status: number; text: string }>) => {
    const { status, text } = await res;
    return [status, JSON.parse(text).error.code];
  };
  assert.deepEqual(await code(json({ content: 'x', text: 'x' })), [400, 'validation_error'], 'a title is still needed');
  assert.deepEqual(await code(json({})), [400, 'validation_error']);
  assert.deepEqual(await code(json({ title: 'x' })), [400, 'validation_error']);
  assert.deepEqual(await code(send('{bad', 'application/json')), [400, 'invalid_json']);
  assert.deepEqual(await code(send('a=b', 'application/x-www-form-urlencoded')), [400, 'invalid_json']);
  assert.equal(threads().length, 1);
});

test('errors come as Slack’s, in plain text', async () => {
  const { w, json, send, hook, threads } = await hooked();
  assert.deepEqual(answer(await json({ text: '' })), { status: 400, text: 'no_text' });
  assert.deepEqual(answer(await json({ blocks: [{ type: 'video' }] })), { status: 400, text: 'no_text' });
  assert.deepEqual(answer(await send(new URLSearchParams({ payload: '{bad' }))), { status: 400, text: 'invalid_payload' });
  assert.deepEqual(answer(await json({ text: 'x'.repeat(100_001) })), { status: 400, text: 'msg_too_long' });
  assert.equal((await json({ text: 'x'.repeat(256 * 1024) })).status, 413);
  assert.equal((await w.admin.post(`/channels/${w.pub}/archive`)).status, 200);
  assert.deepEqual(answer(await json({ text: 'x' })), { status: 410, text: 'channel_is_archived' });
  t.db.prepare('UPDATE incoming_webhooks SET disabled = 1 WHERE id = ?').run(hook.id);
  assert.deepEqual(answer(await json({ text: 'x' })), { status: 403, text: 'action_prohibited' });
  assert.equal(threads().length, 0);
});

test('Slack’s format counts towards the same limit a minute', async () => {
  const { json } = await hooked();
  for (let i = 0; i < 60; i++) assert.equal((await json({ text: `n${i}` })).status, 200);
  assert.equal((await json({ text: 'one more' })).status, 429);
});
