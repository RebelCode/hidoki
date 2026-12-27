import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Transport } from '../services/image-proxy.ts';
import { linkPreviewsIdle, previewLimits, previewNet } from '../services/link-preview.ts';
import type { Lookup } from '../services/ssrf.ts';
import { makeTestApp } from '../testing.ts';
import { capture, comment, newThread, world } from './threads.testkit.ts';

// Pages come from a fake transport: nothing leaves the machine.

const saved = { ...previewNet };
let t: ReturnType<typeof makeTestApp>;
let pages: Record<string, string>;
let fetched: string[];

const lookup: Lookup = async (host) => (host.endsWith('.internal') ? [{ address: '10.1.2.3', family: 4 }] : [{ address: '93.184.215.14', family: 4 }]);
const transport: Transport = async ({ url }) => {
  fetched.push(url.href);
  const html = pages[url.href];
  if (html === undefined) throw new Error('connect ECONNREFUSED');
  return { status: 200, headers: { 'content-type': 'text/html' }, body: (async function* () { yield Buffer.from(html); })(), destroy: () => {} };
};
const page = (title: string, extra = '') => `<html><head><meta property="og:title" content="${title}"><meta property="og:site_name" content="Acme Docs">${extra}</head></html>`;

beforeEach(() => {
  t = makeTestApp({ linkPreviews: true });
  pages = {
    'https://docs.acme.com/plan': page('Q1 plan', '<meta property="og:description" content="What ships when"><meta property="og:image" content="https://cdn.acme.com/plan.png">'),
    'https://docs.acme.com/other': page('Other doc'),
  };
  fetched = [];
  previewLimits.perWorkspace.namespaces.clear();
  Object.assign(previewNet, { lookup, transport, timeoutMs: 1000 });
});
afterEach(async () => {
  await linkPreviewsIdle();
  Object.assign(previewNet, saved);
  t.cleanup();
});

const PLAN = { url: 'https://docs.acme.com/plan', title: 'Q1 plan', description: 'What ships when', siteName: 'Acme Docs', imageUrl: 'https://cdn.acme.com/plan.png' };

test('a comment, thread and message with a public link get a preview through their update events', async () => {
  const w = await world(t);
  const events = capture(t);
  const thread = await newThread(w.bob, w.pub, { content: 'Plan: https://docs.acme.com/plan' });
  assert.equal(thread.linkPreview, null);
  const c = await comment(w.cara, thread.id, { content: 'See [the other one](https://docs.acme.com/other).' });
  await linkPreviewsIdle();

  const threadEvent = events.sent.findLast((s) => s.event.type === 'thread.updated' && (s.event.data as any).id === thread.id);
  assert.deepEqual((threadEvent!.event.data as any).linkPreview, PLAN);
  const commentEvent = events.sent.find((s) => s.event.type === 'comment.updated' && (s.event.data as any).id === c.id);
  assert.equal((commentEvent!.event.data as any).linkPreview.title, 'Other doc');
  assert.deepEqual((await w.bob.get(`/threads/${thread.id}`)).json.thread.linkPreview, PLAN);
  const listed = (await w.bob.get(`/threads/${thread.id}/comments`)).json.comments;
  assert.equal(listed.find((x: any) => x.id === c.id).linkPreview.siteName, 'Acme Docs');
  // The same link twice is fetched once.
  await comment(w.bob, thread.id, { content: 'again https://docs.acme.com/plan' });
  await linkPreviewsIdle();
  assert.equal(fetched.filter((u) => u === 'https://docs.acme.com/plan').length, 1);

  const conv = (await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] })).json.conversation;
  const msg = (await w.admin.post(`/conversations/${conv.id}/messages`, { content: 'https://docs.acme.com/other' })).json.message;
  assert.equal(msg.linkPreview, null);
  await linkPreviewsIdle();
  const msgEvent = events.sent.find((s) => s.event.type === 'message.updated' && (s.event.data as any).id === msg.id);
  assert.equal((msgEvent!.event.data as any).linkPreview.title, 'Other doc');
  const messages = (await w.bob.get(`/conversations/${conv.id}/messages`)).json.messages;
  assert.equal(messages.at(-1).linkPreview.title, 'Other doc');
});

test('private hosts, code and own-server links never get a preview', async () => {
  const w = await world(t);
  const thread = await newThread(w.bob, w.pub, { content: 'Wiki https://wiki.internal/page and `https://docs.acme.com/plan`' });
  const c = await comment(w.bob, thread.id, { content: `Link to ${t.config.publicUrl}/w/1/t/1` });
  await linkPreviewsIdle();
  assert.deepEqual(fetched, []);
  assert.equal((await w.bob.get(`/threads/${thread.id}`)).json.thread.linkPreview, null);
  assert.equal((await w.bob.get(`/threads/${thread.id}/comments`)).json.comments.find((x: any) => x.id === c.id).linkPreview, null);
});

test('the author and admins can remove and restore a preview; others get 403', async () => {
  const w = await world(t);
  const events = capture(t);
  const thread = await newThread(w.bob, w.pub, { content: 'x' });
  const c = await comment(w.bob, thread.id, { content: 'https://docs.acme.com/plan' });
  await linkPreviewsIdle();

  assert.equal((await w.cara.del(`/comments/${c.id}/link-preview`)).status, 403);
  events.clear();
  const removed = await w.bob.del(`/comments/${c.id}/link-preview`);
  assert.equal(removed.status, 200);
  assert.equal(removed.json.comment.linkPreview, null);
  assert.equal((events.sent.find((s) => s.event.type === 'comment.updated')!.event.data as any).linkPreview, null);
  assert.equal((await w.cara.post(`/comments/${c.id}/link-preview`)).status, 403);
  const restored = await w.bob.post(`/comments/${c.id}/link-preview`);
  assert.deepEqual(restored.json.comment.linkPreview, PLAN);

  // An admin removing someone else's preview is written to the audit log.
  assert.equal((await w.admin.del(`/comments/${c.id}/link-preview`)).status, 200);
  const audit = t.db.prepare("SELECT detail FROM audit_log WHERE operation_id = 'removeCommentLinkPreview' ORDER BY id DESC LIMIT 1").get() as { detail: string };
  assert.deepEqual(JSON.parse(audit.detail), { author: w.ids.bob });

  // Removed stays removed when the post is edited and keeps the same link.
  await w.bob.patch(`/comments/${c.id}`, { content: 'still https://docs.acme.com/plan' });
  await linkPreviewsIdle();
  assert.equal((await w.bob.get(`/threads/${thread.id}/comments`)).json.comments.find((x: any) => x.id === c.id).linkPreview, null);

  const t2 = await newThread(w.bob, w.pub, { content: 'https://docs.acme.com/other' });
  await linkPreviewsIdle();
  assert.equal((await w.cara.del(`/threads/${t2.id}/link-preview`)).status, 403);
  assert.equal((await w.admin.del(`/threads/${t2.id}/link-preview`)).json.thread.linkPreview, null);
  assert.equal((await w.bob.post(`/threads/${t2.id}/link-preview`)).json.thread.linkPreview.title, 'Other doc');
  assert.equal((await w.bob.del(`/threads/${thread.id}/link-preview`)).status, 404);

  const conv = (await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.cara] })).json.conversation;
  const msg = (await w.bob.post(`/conversations/${conv.id}/messages`, { content: 'https://docs.acme.com/plan' })).json.message;
  await linkPreviewsIdle();
  assert.equal((await w.cara.del(`/messages/${msg.id}/link-preview`)).status, 403);
  assert.equal((await w.bob.del(`/messages/${msg.id}/link-preview`)).json.message.linkPreview, null);
  assert.equal((await w.bob.post(`/messages/${msg.id}/link-preview`)).json.message.linkPreview.title, 'Q1 plan');
});

test('editing a post to a new first link fetches its preview; editing the link away drops it', async () => {
  const w = await world(t);
  const thread = await newThread(w.bob, w.pub, { content: 'x' });
  const c = await comment(w.bob, thread.id, { content: 'https://docs.acme.com/plan' });
  await linkPreviewsIdle();
  await w.bob.del(`/comments/${c.id}/link-preview`);
  await w.bob.patch(`/comments/${c.id}`, { content: 'now https://docs.acme.com/other' });
  await linkPreviewsIdle();
  const read = async () => (await w.bob.get(`/threads/${thread.id}/comments`)).json.comments.find((x: any) => x.id === c.id).linkPreview;
  assert.equal((await read()).title, 'Other doc');
  await w.bob.patch(`/comments/${c.id}`, { content: 'no link now' });
  await linkPreviewsIdle();
  assert.equal(await read(), null);
  assert.equal((t.db.prepare('SELECT link_preview FROM comments WHERE id = ?').get(c.id) as any).link_preview, null);
});

test('a preview never changes the post version or its ETag', async () => {
  const w = await world(t);
  const thread = await newThread(w.bob, w.pub, { content: 'https://docs.acme.com/plan' });
  const before = (await w.bob.get(`/threads/${thread.id}`)).res.headers.get('etag');
  const version = (t.db.prepare('SELECT version FROM threads WHERE id = ?').get(thread.id) as any).version;
  await linkPreviewsIdle();
  assert.ok((t.db.prepare('SELECT link_preview FROM threads WHERE id = ?').get(thread.id) as any).link_preview);
  assert.equal((t.db.prepare('SELECT version FROM threads WHERE id = ?').get(thread.id) as any).version, version);
  assert.equal((await w.bob.get(`/threads/${thread.id}`)).res.headers.get('etag'), before);
  await w.bob.del(`/threads/${thread.id}/link-preview`);
  assert.equal((t.db.prepare('SELECT version FROM threads WHERE id = ?').get(thread.id) as any).version, version);
});

test('the workspace setting hides existing previews and stops new fetches', async () => {
  const w = await world(t);
  const thread = await newThread(w.bob, w.pub, { content: 'https://docs.acme.com/plan' });
  await linkPreviewsIdle();
  assert.equal((await w.bob.get(`/workspaces/${w.ws}`)).json.workspace.linkPreviews, true);
  assert.equal((await w.bob.patch(`/workspaces/${w.ws}`, { linkPreviews: false })).status, 403);
  const off = await w.admin.patch(`/workspaces/${w.ws}`, { linkPreviews: false });
  assert.equal(off.json.workspace.linkPreviews, false);
  assert.equal((await w.bob.get(`/threads/${thread.id}`)).json.thread.linkPreview, null);

  const c = await comment(w.bob, thread.id, { content: 'https://docs.acme.com/other' });
  await linkPreviewsIdle();
  assert.deepEqual(fetched, ['https://docs.acme.com/plan']);
  assert.equal((t.db.prepare('SELECT link_preview FROM comments WHERE id = ?').get(c.id) as any).link_preview, null);

  await w.admin.patch(`/workspaces/${w.ws}`, { linkPreviews: true });
  assert.deepEqual((await w.bob.get(`/threads/${thread.id}`)).json.thread.linkPreview, PLAN);
});

test('the server-wide switch stops every fetch', async () => {
  t.cleanup();
  t = makeTestApp({ linkPreviews: false });
  const w = await world(t);
  await newThread(w.bob, w.pub, { content: 'https://docs.acme.com/plan' });
  await linkPreviewsIdle();
  assert.deepEqual(fetched, []);
});
