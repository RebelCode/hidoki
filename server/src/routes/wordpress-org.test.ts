import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { checkDue, EVERY_SEC, FAILING_AFTER_SEC, slugFrom } from '../integrations/wporg.ts';
import { fakeWordpressOrg, topic } from '../integrations/wporg.testkit.ts';
import { previewNet } from '../services/link-preview.ts';
import type { Client } from '../testing.ts';
import { capture, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeApiApp>;
let org: ReturnType<typeof fakeWordpressOrg>;
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => {
  t = makeApiApp();
  org = fakeWordpressOrg('93.184.215.14');
  w = await world(t as any);
});
afterEach(() => {
  org.restore();
  t.cleanup();
});

const path = () => `/workspaces/${w.ws}/integrations/wordpress-org/plugins`;
async function follow(body: Record<string, unknown> = {}, as: Client = w.admin) {
  const res = await as.post(path(), { plugin: 'example-form', channelId: w.pub, ...body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { id: number; [k: string]: any };
}
const list = async (as: Client = w.admin) => (await as.get(path())).json.data as { id: number; [k: string]: any }[];
const threads = (channel = w.pub) => all<{ id: number; title: string; content: string; mask: string; creator: number }>(t.db,
  'SELECT id, title, content, mask, creator FROM threads WHERE channel_id = ? ORDER BY id', channel);
const titles = (channel = w.pub) => threads(channel).map((x) => x.title);

// Checks as if the usual wait had passed; each call is a later one.
let later = 0;
beforeEach(() => (later = 0));
const check = (sec = EVERY_SEC * 2) => checkDue(t.deps, now() + (later += sec));

test('what comes after a plugin is added is posted, one thread each, and nothing from before', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ title: 'Old question', at: now() - 5000 })], [topic({ title: 'Old review', stars: 5, at: now() - 6000 })]);
  const added = await follow();
  assert.deepEqual([added.name, added.slug, added.topics, added.reviews, added.status, added.channelId], ['Example Form', 'example-form', true, true, 'ok', w.pub]);
  await check();
  assert.deepEqual(titles(), []);

  form.topics.push(topic({ slug: 'no-email', title: 'No email & no error', html: '<p>It says “sent”.</p>\n<p>Nothing arrives.</p>', author: 'Bo *Lee*', at: now() - 50 }));
  form.reviews.push(topic({ slug: 'nice', title: 'Nice', html: '<p>Works.</p>', stars: 3, at: now() - 40 }));
  await check();
  assert.deepEqual(threads().map(({ title, content }) => ({ title, content })), [
    { title: 'No email & no error', content: 'New support topic for Example Form\n\n> It says “sent”.\n>\n> Nothing arrives.\n\nBy Bo \\*Lee\\* · [View on WordPress.org](https://wordpress.org/support/topic/no-email/)' },
    { title: 'Nice', content: 'New review of Example Form: ★★★☆☆ 3 out of 5 stars\n\n> Works.\n\nBy Ann Baker · [View on WordPress.org](https://wordpress.org/support/topic/nice/)' },
  ]);
  const author = one<{ name: string; kind: string }>(t.db, 'SELECT name, kind FROM users WHERE id = ?', threads()[0]!.creator)!;
  assert.deepEqual({ ...author }, { name: 'WordPress.org', kind: 'integration' });
  assert.deepEqual(JSON.parse(threads()[0]!.mask), { name: 'WordPress.org', avatarUrl: null });
  await check();
  assert.equal(threads().length, 2);
});

test('an empty forum starts from its first topic, and one kind alone posts only that', async () => {
  const form = org.add('example-form', 'Example Form');
  await follow({ topics: false });
  form.topics.push(topic());
  form.reviews.push(topic({ title: 'First review', stars: 1 }));
  await check();
  assert.deepEqual(titles(), ['First review']);
  assert.ok(org.paths().every((p) => p.endsWith('/reviews/feed/')));
});

test('nothing posts twice when a feed drops, reorders, edits or repeats what it lists', async () => {
  const form = org.add('example-form', 'Example Form', Array.from({ length: 40 }, (_, i) => topic({ at: now() - 90_000 + i })));
  await follow();
  const fresh = [topic({ slug: 'a', title: 'A', at: now() - 30 }), topic({ slug: 'b', title: 'B', at: now() - 20 })];
  form.topics.push(...fresh);
  await check();
  assert.deepEqual(titles(), ['A', 'B']);
  const gone = form.topics.splice(20, 21);
  await check();
  assert.deepEqual(titles(), ['A', 'B'], 'older topics that move up are not new');
  form.topics.push(...gone);
  fresh[0]!.title = 'A, edited';
  fresh[0]!.html = '<p>More</p>';
  fresh[0]!.edited = true;
  fresh[0]!.at = now() - 5;
  form.reviews.push({ ...fresh[1]!, stars: 2 });
  await check();
  assert.deepEqual(titles(), ['A', 'B']);
});

test('a crash halfway posts the rest at the next check, and none again', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ at: now() - 5000 })]);
  org.validators = () => ({ etag: '"1"' });
  await follow();
  await check();
  form.topics.push(...Array.from({ length: 14 }, (_, i) => topic({ title: `T${i + 1}`, at: now() - 100 + i })));
  org.validators = () => ({ etag: '"2"' });
  t.db.exec("CREATE TRIGGER crash BEFORE INSERT ON threads WHEN NEW.title = 'T8' BEGIN SELECT raise(ABORT, 'crash'); END");
  const error = console.error;
  console.error = () => {};
  await check();
  console.error = error;
  assert.deepEqual(titles(), ['T5', 'T6', 'T7']);
  t.db.exec('DROP TRIGGER crash');
  await check();
  assert.deepEqual(titles(), ['T5', 'T6', 'T7', 'T8', 'T9', 'T10', 'T11', 'T12', 'T13', 'T14']);
  assert.equal(threads().filter((x) => x.content.includes('more new')).length, 1);
});

test('a burst is ten threads, the oldest of which says how many more there were', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ at: now() - 5000 })], [topic({ at: now() - 5000, stars: 5 })]);
  await follow();
  form.topics.push(...Array.from({ length: 12 }, (_, i) => topic({ title: `T${i}`, at: now() - 100 + i })));
  form.reviews.push(topic({ title: 'R', stars: 4, at: now() - 200 }));
  await check();
  assert.deepEqual(titles(), ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10', 'T11']);
  const lines = threads().map((x) => x.content.split('\n\n').at(-1)!);
  assert.equal(lines[0], '3 more new support topics and reviews came before this one: [see them on WordPress.org](https://wordpress.org/support/plugin/example-form/)');
  assert.ok(lines.slice(1).every((l) => l.startsWith('By Ann Baker')));
  await check();
  assert.equal(threads().length, 10);
  form.reviews.push(...Array.from({ length: 35 }, (_, i) => topic({ stars: 1, at: now() - 30 + i / 2 })));
  await check();
  assert.equal(threads().length, 20);
  assert.match(threads()[10]!.content, /\n\nAt least 20 more new reviews came before this one: \[see them on WordPress\.org\]\(https:\/\/wordpress\.org\/support\/plugin\/example-form\/reviews\/\)$/);
});

test('hostile text reaches the channel without mentioning anyone, and no page it links to is fetched', async () => {
  t.deps.config.linkPreviews = true;
  const fetched: string[] = [];
  const real = previewNet.transport;
  previewNet.transport = async ({ url }) => {
    fetched.push(url.href);
    throw new Error('no');
  };
  try {
    const form = org.add('example-form', 'Evil [x](mention://user/1)', []);
    const seen = capture(t as any);
    await follow({ channelId: w.pub });
    const old = (await w.admin.post(`/channels/${w.pub}/threads`, { title: 'Plan', content: 'x' })).json.thread;
    form.topics.push(topic({
      title: `[Bob](mention://user/${w.ids.bob}) ${'long '.repeat(100)}`, author: `[Bob](mention://user/${w.ids.bob})`,
      html: `<p>[Bob](mention://user/${w.ids.bob}) ${t.config.publicUrl}/w/${w.ws}/ch/${w.pub}/t/${old.id} <img src="https://evil.example/x.png"></p>`,
    }));
    await check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const post = threads().at(-1)!;
    assert.ok(post.title.length <= 200 && post.title.endsWith('…'));
    assert.equal(all(t.db, 'SELECT * FROM mentions').length, 0);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments')!.n, 0);
    assert.ok(!post.content.includes('evil.example'));
    assert.deepEqual(fetched, []);
    assert.ok(seen.sent.some((s) => s.event.type === 'thread.created'));
  } finally {
    previewNet.transport = real;
  }
});

test('one read per plugin however many teams follow it, one at a time, saying only the product’s name', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ at: now() - 900 })]);
  org.add('other-form', 'Other Form');
  await follow();
  await follow({ channelId: w.priv });
  await follow({ plugin: 'other-form' });
  org.requests.length = 0;
  form.topics.push(topic({ title: 'New' }));
  await Promise.all([check(), checkDue(t.deps, now() + EVERY_SEC * 2), follow({ plugin: 'other-form', channelId: w.priv })]);
  assert.deepEqual([titles(), titles(w.priv)], [['New'], ['New']]);
  assert.equal(org.busiest, 1);
  assert.equal(org.paths().filter((p) => p === '/support/plugin/example-form/feed/').length, 1);
  for (const r of org.requests) {
    assert.equal(new URL(r.url).origin, 'https://wordpress.org');
    assert.deepEqual(r.headers, { 'user-agent': 'Hidoki', accept: 'application/rss+xml', 'accept-encoding': 'identity' });
  }
});

test('a check comes about every 15 minutes, and asks only for what changed when WordPress.org says how', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ at: now() - 900 })]);
  let version = 1;
  org.validators = () => ({ etag: `"${version}"`, 'last-modified': 'Mon, 01 Jun 2026 10:00:00 GMT' });
  await follow({ reviews: false });
  await checkDue(t.deps, now() + EVERY_SEC * 0.85);
  assert.equal(org.requests.length, 1, 'not due yet');
  await check(EVERY_SEC * 1.15);
  await check();
  assert.deepEqual(org.requests.map((r) => [r.headers['if-none-match'], r.headers['if-modified-since']]),
    [[undefined, undefined], [undefined, undefined], ['"1"', 'Mon, 01 Jun 2026 10:00:00 GMT']]);
  assert.equal((await list())[0]!.status, 'ok');
  version = 2;
  form.topics.push(topic({ title: 'New' }));
  await check();
  assert.deepEqual(titles(), ['New']);
  await follow({ reviews: false, channelId: w.priv });
  run(t.db, 'UPDATE wporg_subscriptions SET topics_since = NULL WHERE channel_id = ?', w.priv);
  await check();
  assert.equal(org.requests.at(-1)!.headers['if-none-match'], undefined, 'someone who has not started needs the whole feed');
});

test('failures wait longer each time, and show in the settings after a week, never in the channel', async () => {
  org.add('example-form', 'Example Form');
  await follow();
  const waits: number[] = [];
  let at = now();
  for (const reply of ['refuse', 'hang', { status: 500 }, { status: 200, body: '<html>Down</html>' }, { status: 200, body: 'x'.repeat(3_000_000) }, { status: 302, headers: { location: 'https://evil.example/' } }] as const) {
    org.answer = () => reply;
    at = one<{ n: number }>(t.db, 'SELECT next_at AS n FROM wporg_plugins')!.n;
    await checkDue(t.deps, at);
    waits.push((one<{ n: number }>(t.db, 'SELECT next_at AS n FROM wporg_plugins')!.n - at) / EVERY_SEC);
  }
  waits.forEach((wait, i) => assert.ok(wait >= 0.9 * 2 ** i - 0.01 && wait <= 1.1 * 2 ** i + 0.01, String(waits)));
  assert.ok(org.requests.every((r) => r.url.startsWith('https://wordpress.org/')), 'a redirect is not followed');
  assert.equal((await list())[0]!.status, 'retrying');
  run(t.db, 'UPDATE wporg_plugins SET failing_since = ?', now() - FAILING_AFTER_SEC);
  const [failing] = await list();
  assert.deepEqual([failing!.status, failing!.failingSince !== null], ['failing', true]);
  org.answer = null;
  await checkDue(t.deps, at + 30 * 86_400);
  assert.deepEqual([(await list())[0]!.status, (await list())[0]!.failingSince], ['ok', null]);
  org.plugins.clear();
  await checkDue(t.deps, at + 60 * 86_400);
  assert.equal((await list())[0]!.status, 'gone');
  assert.deepEqual(titles(), []);
});

test('when WordPress.org asks for a break, every plugin waits', async () => {
  org.add('example-form', 'Example Form');
  org.add('other-form', 'Other Form');
  await follow();
  await follow({ plugin: 'other-form' });
  org.requests.length = 0;
  org.answer = () => ({ status: 429, headers: { 'retry-after': '7200' } });
  const start = now() + EVERY_SEC * 2;
  await checkDue(t.deps, start);
  await checkDue(t.deps, start + 7100);
  assert.equal(org.requests.length, 1);
  const res = await w.admin.post(path(), { plugin: 'third-form', channelId: w.pub });
  assert.deepEqual([res.status, res.json.code], [503, 'wordpress_org_unavailable']);
  assert.equal(org.requests.length, 1);
  org.answer = null;
  await checkDue(t.deps, start + 86_400);
  assert.equal(org.requests.length, 5);
});

test('adding says what is wrong, and keeps nothing', async () => {
  org.add('example-form', 'Example Form');
  const add = async (body: Record<string, unknown>) => {
    const res = await w.admin.post(path(), { channelId: w.pub, ...body });
    return [res.status, res.json.code];
  };
  assert.deepEqual(await add({ plugin: 'no-such-plugin' }), [404, 'wordpress_org_not_found']);
  assert.deepEqual(await add({ plugin: 'https://example.com/plugins/example-form/' }), [400, 'wordpress_org_address']);
  assert.deepEqual(await add({ plugin: 'example-form', topics: false, reviews: false }), [422, 'validation_error']);
  org.answer = () => 'refuse';
  assert.deepEqual(await add({ plugin: 'example-form' }), [503, 'wordpress_org_unavailable']);
  org.answer = null;
  assert.deepEqual(await list(), []);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM wporg_plugins')!.n, 0);
  assert.equal((await add({ plugin: ' https://WordPress.org/plugins/Example-Form/#reviews ' }))[0], 201);
  assert.deepEqual(await add({ plugin: 'example-form' }), [409, 'wordpress_org_exists']);
  await w.admin.post(`/channels/${w.guestRoom}/archive`);
  assert.deepEqual(await add({ plugin: 'example-form', channelId: w.guestRoom }), [409, 'archived']);
  run(t.db, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19)
    INSERT INTO wporg_subscriptions (workspace_id, channel_id, slug, topics, reviews, user_id, created_at, updated_at) SELECT ?, ?, 'x' || i, 1, 1, 1, 0, 0 FROM n`, w.ws, w.pub);
  const asked = org.requests.length;
  assert.deepEqual(await add({ plugin: 'other-form' }), [409, 'too_many_wordpress_org']);
  assert.equal(org.requests.length, asked);
});

test('a slug or an address on WordPress.org names a plugin, and nothing else does', () => {
  for (const text of ['example-form', ' Example-Form ', 'https://wordpress.org/plugins/example-form/', 'wordpress.org/plugins/example-form', 'https://de.wordpress.org/plugins/example-form/#faq',
    'https://wordpress.org/support/plugin/example-form/reviews/?filter=5', 'http://wordpress.org/support/plugin/example-form']) assert.equal(slugFrom(text), 'example-form', text);
  for (const text of ['', 'example form', '../x', 'https://wordpress.org/', 'https://wordpress.org/themes/x/', 'https://wordpress.org.evil.example/plugins/x/', 'https://evil.example/plugins/x', 'https://wordpress.org/plugins/%2e%2e%2fx/', 'x'.repeat(300)]) {
    assert.equal(slugFrom(text), null, text);
  }
});

test('members set up their own once an admin lets them, and guests never do', async () => {
  org.add('example-form', 'Example Form');
  assert.equal((await w.bob.post(path(), { plugin: 'example-form', channelId: w.pub })).status, 403);
  assert.equal(org.requests.length, 0);
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  assert.equal((await w.guest.post(path(), { plugin: 'example-form', channelId: w.guestRoom })).status, 403);
  assert.equal((await w.cara.post(path(), { plugin: 'example-form', channelId: w.priv })).status, 404);
  const his = await follow({}, w.bob);
  const hers = await follow({ channelId: w.guestRoom });
  assert.deepEqual([(await list(w.bob)).map((p) => p.id), (await list()).map((p) => p.id), await list(w.cara)], [[his.id], [his.id, hers.id], []]);
  assert.equal((await w.bob.patch(`${path()}/${hers.id}`, { paused: true })).status, 404);
  assert.equal((await w.bob.del(`${path()}/${hers.id}`)).status, 404);
  assert.equal((await w.bob.patch(`${path()}/${his.id}`, { channelId: w.guestRoom })).status, 404);
});

test('it stops while whoever set it up could not post, says why, and starts afresh for whoever changes it', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ at: now() - 900 })]);
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const { id } = await follow({}, w.bob);
  const why = async () => {
    const [p] = await list();
    return [p!.status, p!.onHold];
  };
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: true });
  assert.deepEqual(await why(), ['on_hold', 'not_allowed']);
  form.topics.push(topic({ title: 'Missed' }));
  org.requests.length = 0;
  await check();
  assert.equal(org.requests.length, 0, 'nobody to read it for');
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  await w.admin.post(`/channels/${w.pub}/archive`);
  assert.deepEqual(await why(), ['on_hold', 'archived']);
  await w.admin.post(`/channels/${w.pub}/unarchive`);
  t.deps.billing = { isReadOnlyWorkspace: () => true, stop() {} } as any;
  assert.deepEqual(await why(), ['on_hold', 'read_only']);
  await check();
  t.deps.billing = null;
  await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`);
  assert.deepEqual(await why(), ['on_hold', 'author_removed']);
  await check();
  assert.deepEqual(titles(), []);
  assert.equal((await w.admin.patch(`${path()}/${id}`, { topics: true })).json.status, 'ok');
  await checkDue(t.deps, now() + 1);
  assert.deepEqual(titles(), [], 'marks where to start again');
  form.topics.push(topic({ title: 'Next', at: now() - 5 }));
  await check();
  assert.deepEqual(titles(), ['Next']);
});

test('losing sight of the channel holds it too', async () => {
  org.add('example-form', 'Example Form');
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  await follow({ channelId: w.priv }, w.bob);
  await w.bob.post(`/channels/${w.priv}/leave`);
  assert.deepEqual((await list()).map((p) => p.onHold), ['not_member']);
});

test('pause, resume, move and choose what to post', async () => {
  const form = org.add('example-form', 'Example Form', [topic({ at: now() - 900 })], [topic({ stars: 5, at: now() - 900 })]);
  const { id } = await follow({ reviews: false });
  const change = async (body: Record<string, unknown>) => {
    const res = await w.admin.patch(`${path()}/${id}`, body);
    return res.status === 200 ? res.json : [res.status, res.json.code];
  };
  assert.equal((await change({ paused: true })).status, 'paused');
  form.topics.push(topic({ title: 'While paused', at: now() - 100 }));
  org.requests.length = 0;
  await check();
  assert.equal(org.requests.length, 0);
  assert.equal((await change({ paused: false })).status, 'ok');
  await checkDue(t.deps, now() + 1);
  assert.deepEqual([org.requests.length, titles()], [1, []]);

  form.topics.push(topic({ title: 'Moved', at: now() - 50 }));
  form.reviews.push(topic({ title: 'Old review', stars: 2, at: now() - 50 }));
  assert.deepEqual([(await change({ channelId: w.guestRoom, reviews: true })).channelId, (await change({ topics: false, reviews: false }))], [w.guestRoom, [400, 'nothing_picked']]);
  await check();
  assert.deepEqual([titles(), titles(w.guestRoom)], [[], ['Moved']]);
  await follow();
  assert.deepEqual(await change({ channelId: w.pub }), [409, 'wordpress_org_exists']);
  assert.deepEqual(await change({ channelId: 9999 }), [404, 'not_found']);
});

test('removing one keeps its threads, drops its author from the team and stops the reads', async () => {
  const form = org.add('example-form', 'Example Form');
  const { id } = await follow();
  form.topics.push(topic({ title: 'Kept' }));
  await check();
  const { creator } = threads()[0]!;
  assert.equal((await w.admin.del(`${path()}/${id}`)).status, 200);
  assert.equal(one<{ removed: number }>(t.db, 'SELECT removed FROM users WHERE id = ?', creator)!.removed, 1);
  org.requests.length = 0;
  await check();
  assert.deepEqual([org.requests.length, titles()], [0, ['Kept']]);
  for (const table of ['wporg_plugins', 'wporg_subscriptions', 'wporg_posts']) assert.equal(all(t.db, `SELECT * FROM ${table}`).length, 0, table);
});

test('what was posted long ago is forgotten without coming back', async () => {
  const form = org.add('example-form', 'Example Form');
  await follow();
  form.topics.push(topic({ title: 'Once' }));
  await check();
  await check(100 * 86_400);
  assert.equal(all(t.db, 'SELECT * FROM wporg_posts').length, 0);
  await check();
  assert.deepEqual(titles(), ['Once']);
});
