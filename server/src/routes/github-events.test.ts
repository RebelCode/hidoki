import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { EVENT_GROUPS, repoFrom } from '../integrations/github-activity.ts';
import { KEEP_DELIVERIES_SEC } from '../integrations/github-events.ts';
import {
  deliveryHeaders, deliveryId, issue, issueComment, issues, onPull, person, ping, pullRequest, release, repository, review, sign, workflowRun,
} from '../integrations/github-events.testkit.ts';
import { useIntegrationTransport } from '../integrations/http.ts';
import { fakeProviders, GH_TOKEN } from '../integrations/integrations.testkit.ts';
import { previewNet } from '../services/link-preview.ts';
import { runSweeps } from '../services/scheduler.ts';
import { checkStoredSecrets, sealStoredSecrets } from '../services/stored-secrets.ts';
import type { Client } from '../testing.ts';
import { capture, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeApiApp>;
let w: Awaited<ReturnType<typeof world>>;
const start = async () => {
  t = makeApiApp({ secretKey: randomBytes(32).toString('base64') });
  w = await world(t as any);
};
beforeEach(start);
afterEach(() => {
  mock.timers.reset();
  t.cleanup();
});
// The limits count by the clock, so with it stopped a slow machine counts the same.
async function stopClock() {
  t.cleanup();
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await start();
}

type Hook = { id: number; payloadUrl: string; secret: string; [k: string]: any };
type Body = Record<string, unknown>;

const path = () => `/workspaces/${w.ws}/integrations/github-events/repos`;
async function follow(body: Body = {}, as: Client = w.admin) {
  const res = await as.post(path(), { repo: 'acme/web', channelId: w.pub, events: [...EVENT_GROUPS], ...body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as Hook;
}
const list = async (as: Client = w.admin) => (await as.get(path())).json.data as Hook[];
const change = async (id: number, body: Body, as: Client = w.admin) => as.patch(`${path()}/${id}`, body);

const GITHUB = '192.30.252.1';
async function post(hook: Pick<Hook, 'payloadUrl'>, body: string | ReadableStream, headers: Record<string, string>, from = GITHUB) {
  const res = await t.app.request(new URL(hook.payloadUrl).pathname, { method: 'POST', body, headers, duplex: 'half' } as RequestInit,
    { incoming: { socket: { remoteAddress: from, remoteFamily: 'IPv4', remotePort: 40_000 } } });
  return { status: res.status, json: (await res.json()) as any };
}
const send = (hook: Hook, event: string, payload: Body, id?: string, from?: string) => {
  const body = JSON.stringify(payload);
  return post(hook, body, deliveryHeaders(event, hook.secret, body, id), from);
};
// Sends one that is taken, and says what became of it.
async function deliver(hook: Hook, event: string, payload: Body, id?: string): Promise<string> {
  const res = await send(hook, event, payload, id);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.result;
}

const threads = (channel = w.pub) => all<{ id: number; title: string; content: string; mask: string; creator: number }>(t.db,
  'SELECT id, title, content, mask, creator FROM threads WHERE channel_id = ? AND deleted = 0 ORDER BY id', channel);
const comments = (threadId: number) => all<{ content: string }>(t.db, 'SELECT content FROM comments WHERE thread_id = ? AND system_message IS NULL ORDER BY obj_index', threadId).map((c) => c.content);
const said = (channel = w.pub) => threads(channel).map((x) => [x.title, ...comments(x.id)]);
const count = (table: string) => one<{ n: number }>(t.db, `SELECT count(*) AS n FROM ${table}`)!.n;

test('a pull request is one thread, and what happens to it a comment there', async () => {
  const hook = await follow();
  assert.equal(await deliver(hook, 'pull_request', pullRequest('opened', { draft: true })), 'posted');
  assert.deepEqual(threads().map(({ title, content }) => ({ title, content })), [{
    title: 'Fix the login page (#12)',
    content: 'Draft pull request #12 in acme/web, from fix-login into main\n\n> The form was sent twice.\n>\n> - one click, one request\n\nBy ann · [View on GitHub](https://github.com/acme/web/pull/12)',
  }]);
  const author = one<{ name: string; kind: string }>(t.db, 'SELECT name, kind FROM users WHERE id = ?', threads()[0]!.creator)!;
  assert.deepEqual({ ...author }, { name: 'GitHub', kind: 'integration' });
  assert.deepEqual(JSON.parse(threads()[0]!.mask), { name: 'GitHub', avatarUrl: null });

  await deliver(hook, 'pull_request', pullRequest('ready_for_review'));
  await deliver(hook, 'pull_request', pullRequest('converted_to_draft', { draft: true }));
  await deliver(hook, 'pull_request', pullRequest('closed', { state: 'closed' }));
  await deliver(hook, 'pull_request', pullRequest('reopened', {}, { sender: person('ben', 5002) }));
  await deliver(hook, 'pull_request', pullRequest('closed', { state: 'closed', merged: true, merged_by: person('cho', 5003) }));
  assert.deepEqual(said(), [['Fix the login page (#12)', 'ann marked this as ready for review', 'ann turned this back into a draft',
    'ann closed this without merging it', 'ben reopened this', 'cho merged this']]);
});

test('reviews are posted when they approve, ask for changes or say something', async () => {
  const hook = await follow();
  await deliver(hook, 'pull_request', pullRequest('opened'));
  await deliver(hook, 'pull_request_review', review('approved', null));
  await deliver(hook, 'pull_request_review', review('changes_requested', 'Please add a test.'));
  await deliver(hook, 'pull_request_review', review('commented', 'Nice.'));
  assert.equal(await deliver(hook, 'pull_request_review', review('commented', null)), 'ignored');
  assert.equal(await deliver(hook, 'pull_request_review', review('commented', '<!-- nothing -->')), 'ignored');
  for (const action of ['dismissed', 'edited']) assert.equal(await deliver(hook, 'pull_request_review', review('approved', 'x', {}, { action })), 'ignored');
  const view = '[View on GitHub](https://github.com/acme/web/pull/12#pullrequestreview-80001)';
  assert.deepEqual(comments(threads()[0]!.id), [`ben approved this\n\n${view}`, `ben requested changes\n\n> Please add a test.\n\n${view}`, `ben reviewed this\n\n> Nice.\n\n${view}`]);
});

test('an issue is one thread, closed with the reason, and comments on issues and pull requests go to theirs', async () => {
  const hook = await follow();
  await deliver(hook, 'issues', issues('opened'));
  assert.equal(threads()[0]!.content, 'Issue #31 in acme/web\n\n> It takes ten seconds.\n\nBy cho · [View on GitHub](https://github.com/acme/web/issues/31)');
  for (const state_reason of ['completed', 'not_planned', 'duplicate', null, 'constructor']) await deliver(hook, 'issues', issues('closed', { state: 'closed', state_reason }));
  await deliver(hook, 'issues', issues('reopened', { state_reason: 'reopened' }));
  await deliver(hook, 'issue_comment', issueComment('Same here.'));
  await deliver(hook, 'pull_request', pullRequest('opened'));
  await deliver(hook, 'issue_comment', issueComment('Looks good.', onPull));
  for (const action of ['edited', 'deleted', 'pinned']) assert.equal(await deliver(hook, 'issue_comment', issueComment('x', {}, { action })), 'ignored');
  assert.deepEqual(said(), [
    ['Search is slow (#31)', 'ann closed this as completed', 'ann closed this as not planned', 'ann closed this as a duplicate', 'ann closed this', 'ann closed this', 'ann reopened this',
      'ben commented\n\n> Same here.\n\n[View on GitHub](https://github.com/acme/web/issues/31#issuecomment-70001)'],
    ['Fix the login page (#12)', 'ben commented\n\n> Looks good.\n\n[View on GitHub](https://github.com/acme/web/pull/12#issuecomment-70001)'],
  ]);
});

test('a published release is one thread', async () => {
  const hook = await follow();
  await deliver(hook, 'release', release('published'));
  await deliver(hook, 'release', release('published', { id: 50_002, tag_name: 'v3/beta (1)', name: '', body: null, prerelease: true }));
  for (const action of ['created', 'released', 'prereleased', 'edited', 'deleted', 'unpublished']) assert.equal(await deliver(hook, 'release', release(action, { id: 50_003 })), 'ignored');
  assert.equal(await deliver(hook, 'release', release('published', { published_at: '2026-12-02T10:00:00Z' })), 'ignored', 'published again after a while as a draft');
  assert.deepEqual(threads().map(({ title, content }) => ({ title, content })), [
    { title: 'Release: Winter release', content: 'Release v2.1.0 of acme/web\n\n> New\n>\n> - Faster search\n\nBy ann · [View on GitHub](https://github.com/acme/web/releases/tag/v2.1.0)' },
    { title: 'Release: v3/beta (1)', content: 'Pre-release v3/beta (1) of acme/web\n\nBy ann · [View on GitHub](https://github.com/acme/web/releases/tag/v3%2Fbeta%20%281%29)' },
  ]);
});

test('a failing build is one thread until it passes, and the next failure starts another', async () => {
  const hook = await follow();
  const run = (n: number, conclusion: string, over: Body = {}) => deliver(hook, 'workflow_run', workflowRun(conclusion, { run_number: n, ...over }));
  assert.equal(await run(163, 'success'), 'ignored');
  await run(164, 'failure');
  assert.deepEqual(threads().map(({ title, content }) => ({ title, content })), [{
    title: 'CI failed on main',
    content: 'CI failed on main in acme/web: [run 164](https://github.com/acme/web/actions/runs/40164)\n\n> Speed up search\n\nCommit 3484a3f · Started by ann',
  }]);
  await run(165, 'timed_out');
  assert.equal(await run(165, 'cancelled', { run_attempt: 2 }), 'ignored');
  await run(166, 'failure', { workflow_id: 30_002, name: 'Deploy' });
  await run(165, 'success', { run_attempt: 3 });
  assert.equal(await run(166, 'success'), 'ignored');
  await run(167, 'timed_out');
  await run(168, 'startup_failure');
  await run(169, 'success');
  await run(170, 'startup_failure', { workflow_id: 30_003, name: 'Nightly' });
  assert.match(threads().at(-1)!.content, /^Nightly failed to start on main in acme\/web: /);
  const link = (n: number) => `[run ${n}](https://github.com/acme/web/actions/runs/${40_000 + n})`;
  assert.deepEqual(said(), [['CI failed on main', `Timed out again: ${link(165)}`, `Passing again: ${link(165)}`], ['Deploy failed on main'],
    ['CI timed out on main', `Failed to start again: ${link(168)}`, `Passing again: ${link(169)}`], ['Nightly failed to start on main']]);
});

test('a build counts only on the default branch, and a slow run that ends late changes nothing', async () => {
  const hook = await follow();
  const run = (over: Body, conclusion = 'failure', rest: Body = {}) => deliver(hook, 'workflow_run', workflowRun(conclusion, over, rest));
  assert.equal(await run({ head_branch: 'fix-login' }), 'ignored');
  assert.equal(await run({ event: 'pull_request' }), 'ignored');
  assert.equal(await run({ event: 'pull_request_target', head_repository: repository('eve/web', 6666) }), 'ignored');
  assert.equal(await run({ head_repository: repository('eve/web', 6666) }), 'ignored', "a fork's main isn't this one's");
  assert.equal(await run({ head_branch: null }), 'ignored');
  for (const action of ['requested', 'in_progress']) assert.equal(await run({}, 'failure', { action }), 'ignored');
  assert.deepEqual(threads(), []);
  await run({ run_number: 170 }, 'success');
  assert.equal(await run({ run_number: 169 }), 'ignored');
  await run({ run_number: 172 });
  assert.equal(await run({ run_number: 171 }, 'success'), 'ignored', 'still failing');
  assert.deepEqual(said(), [['CI failed on main']]);
});

test('unknown events, other actions and groups that are off are taken and post nothing', async () => {
  const hook = await follow({ events: ['issues'] });
  for (const action of ['synchronize', 'edited', 'labeled', 'review_requested', 'constructor', '__proto__']) assert.equal(await deliver(hook, 'pull_request', pullRequest(action)), 'ignored', action);
  for (const action of ['edited', 'assigned', 'transferred', 'deleted']) assert.equal(await deliver(hook, 'issues', issues(action)), 'ignored', action);
  assert.equal(await deliver(hook, 'push', { ref: 'refs/heads/main', repository: repository() }), 'ignored');
  assert.equal(await deliver(hook, 'an_event_from_the_future', { repository: repository() }), 'ignored');
  assert.equal(await deliver(hook, 'pull_request', pullRequest('opened')), 'ignored', 'off');
  assert.equal(await deliver(hook, 'issues', { action: 'opened', issue: 'x', repository: repository() }), 'ignored');
  assert.deepEqual([count('threads'), count('github_deliveries')], [0, 0]);
  assert.equal((await list())[0]!.status, 'ok', 'it has been heard from');
  await change(hook.id, { events: ['pull_requests'] });
  assert.equal(await deliver(hook, 'pull_request', pullRequest('opened')), 'posted');
  assert.equal(await deliver(hook, 'issues', issues('opened')), 'ignored');
});

test('by default everything but comments is posted', async () => {
  const res = await w.admin.post(path(), { repo: 'acme/web', channelId: w.pub });
  assert.deepEqual(res.json.events, ['pull_requests', 'reviews', 'issues', 'releases', 'builds']);
});

test('a ping connects it, and only a signed one', async () => {
  const hook = await follow();
  const state = async () => {
    const [x] = await list();
    return [x!.status, x!.lastDeliveryAt === null];
  };
  assert.deepEqual(await state(), ['waiting', true]);
  assert.equal((await send({ ...hook, secret: 'wrong' }, 'ping', ping())).status, 401);
  assert.deepEqual(await state(), ['waiting', true]);
  assert.equal(await deliver(hook, 'ping', ping()), 'connected');
  assert.deepEqual(await state(), ['ok', false]);
  assert.equal(count('threads'), 0);
});

test("the signature is checked on the bytes as they came, with GitHub's own example", async () => {
  assert.equal(sign("It's a Secret to Everybody", 'Hello, World!'), 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17');
  const hook = await follow();
  const body = JSON.stringify(issues('opened', { title: 'Größe, 大きさ, 🚀' }));
  const good = deliveryHeaders('issues', hook.secret, body);
  const signature = good['x-hub-signature-256']!;
  const { 'x-hub-signature-256': _, ...unsigned } = good;
  const bad: [string, string, Record<string, string>][] = [
    ['none', body, unsigned],
    ['only the old kind', body, { ...unsigned, 'x-hub-signature': 'sha1=7d38cdd689735b008b3c702edd92eea23791c5f6' }],
    ['another secret', body, deliveryHeaders('issues', 'another', body)],
    ['empty secret', body, deliveryHeaders('issues', '', body)],
    ['cut short', body, { ...good, 'x-hub-signature-256': signature.slice(0, -2) }],
    ['no prefix', body, { ...good, 'x-hub-signature-256': signature.slice(7) }],
    ['not hex', body, { ...good, 'x-hub-signature-256': `sha256=${'z'.repeat(64)}` }],
    ['one digit off', body, { ...good, 'x-hub-signature-256': signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0') }],
    ['same JSON, other bytes', JSON.stringify(JSON.parse(body), null, 1), good],
    ['not JSON at all', '{', { ...good }],
  ];
  for (const [why, sent, headers] of bad) {
    const res = await post(hook, sent, headers);
    assert.deepEqual([res.status, res.json.error.code], [401, 'bad_signature'], why);
  }
  assert.deepEqual([count('threads'), count('github_deliveries'), (await list())[0]!.lastDeliveryAt], [0, 0, null]);
  assert.equal((await post(hook, body, good)).json.result, 'posted');
  assert.equal(threads()[0]!.title, 'Größe, 大きさ, 🚀 (#31)');
});

test('what is signed and still not a delivery is refused, and a form is read too', async () => {
  const hook = await follow();
  const body = '{"action":';
  assert.deepEqual((await post(hook, body, deliveryHeaders('issues', hook.secret, body))).json.error.code, 'invalid_json');
  for (const text of ['null', '[]', '"x"', '{}', '{"repository":null}']) {
    assert.equal((await post(hook, text, deliveryHeaders('issues', hook.secret, text))).json.error.code, 'wrong_repository', text);
  }
  const json = JSON.stringify(issues('opened'));
  const { 'x-github-delivery': _, ...anonymous } = deliveryHeaders('issues', hook.secret, json);
  assert.deepEqual((await post(hook, json, anonymous)).json.error.code, 'not_a_delivery');
  const form = new URLSearchParams({ payload: json }).toString();
  assert.equal((await post(hook, form, { ...deliveryHeaders('issues', hook.secret, form), 'content-type': 'application/x-www-form-urlencoded' })).json.result, 'posted');
});

test('another repository is refused, and a rename is followed', async () => {
  const hook = await follow({ repo: 'Acme/Web' });
  const res = await send(hook, 'issues', issues('opened', {}, { repository: repository('acme/api', 7002) }));
  assert.deepEqual([res.status, res.json.error.code], [422, 'wrong_repository']);
  assert.equal((await list())[0]!.status, 'waiting');
  await deliver(hook, 'issues', issues('opened'));
  assert.equal((await list())[0]!.repo, 'acme/web');
  assert.equal((await send(hook, 'issues', issues('closed', {}, { repository: repository('acme/web', 7999) }))).status, 422, 'a new repository under the old name');

  await deliver(hook, 'issues', issues('closed', {}, { repository: repository('acme/site') }));
  assert.deepEqual([(await list())[0]!.repo, (await list())[0]!.url], ['acme/site', 'https://github.com/acme/site']);
  assert.deepEqual(said(), [['Search is slow (#31)', 'ann closed this']]);
  await deliver(hook, 'issues', issues('opened', { number: 32 }, { repository: repository('acme/site') }));
  assert.match(threads()[1]!.content, /^Issue #32 in acme\/site[^]*\(https:\/\/github\.com\/acme\/site\/issues\/32\)$/);
});

test('an old delivery sent again after a rename leaves the new name, and goes to its thread', async () => {
  fakeProviders(t.deps);
  await w.admin.put(`/workspaces/${w.ws}/integrations/github`, { token: GH_TOKEN });
  const mine = await newThread(w.bob, w.pub, { title: 'Login is broken' });
  const { number } = await file(mine.id);
  const hook = await follow();
  const before = repository('acme/web', 7001, '2026-11-02T09:30:00Z');
  const after = repository('acme/site', 7001, '2026-11-05T12:00:00Z');
  const names = async () => (await list())[0]!.repo;
  await deliver(hook, 'issues', issues('opened', {}, { repository: before }));
  await deliver(hook, 'ping', ping({ repository: after }));
  assert.equal(await names(), 'acme/site');

  await deliver(hook, 'issues', issues('closed', {}, { repository: before }));
  await deliver(hook, 'issues', issues('closed', { number }, { repository: before }));
  assert.equal(await names(), 'acme/site');
  assert.deepEqual([said().at(-1), comments(mine.id)], [['Search is slow (#31)', 'ann closed this'], ['ann closed this']]);

  await deliver(hook, 'issues', issues('reopened', {}, { repository: repository('acme/web', 7001, null) }));
  assert.equal(await names(), 'acme/site', 'one without a date');
  await deliver(hook, 'ping', ping({ repository: repository('acme/shop', 7001, '2026-11-05T12:00:00Z') }));
  assert.equal(await names(), 'acme/shop', 'the same second counts as newer');
  await deliver(hook, 'ping', ping({ repository: repository('acme/shop', 7001, '2999-01-01T00:00:00Z') }));
  await deliver(hook, 'ping', ping({ repository: repository('acme/last', 7001, new Date((now() + 60) * 1000).toISOString()) }));
  assert.equal(await names(), 'acme/last', 'a date far ahead keeps no later name out');
});

test('a repository whose deliveries have no date is still followed', async () => {
  const hook = await follow();
  await deliver(hook, 'ping', ping({ repository: repository('acme/web', 7001, null) }));
  await deliver(hook, 'ping', ping({ repository: repository('acme/site', 7001, null) }));
  assert.equal((await list())[0]!.repo, 'acme/site');
});

test('a body that was dealt with is not posted again under another id', async () => {
  const hook = await follow();
  const closed = issues('closed');
  assert.equal(await deliver(hook, 'issues', closed), 'posted');
  assert.equal(await deliver(hook, 'issues', closed), 'duplicate');
  const reopened = issues('reopened');
  await change(hook.id, { paused: true });
  assert.equal(await deliver(hook, 'issues', reopened), 'paused');
  await change(hook.id, { paused: false });
  assert.equal(await deliver(hook, 'issues', reopened), 'posted', 'one refused during a pause is not on record');
  assert.equal(await deliver(hook, 'issues', reopened), 'duplicate');
  const other = await follow({ channelId: w.priv });
  assert.equal(await deliver(other, 'issues', closed), 'posted', 'each webhook has its own record');
  assert.deepEqual(said(), [['Search is slow (#31)', 'ann closed this', 'ann reopened this']]);
});

test('a delivery is posted once, however often it comes, and is forgotten after a year', async () => {
  const hook = await follow();
  await deliver(hook, 'pull_request', pullRequest('opened'));
  const id = deliveryId();
  const closed = pullRequest('closed');
  const both = await Promise.all([deliver(hook, 'pull_request', closed, id), deliver(hook, 'pull_request', closed, id)]);
  assert.deepEqual(both.sort(), ['duplicate', 'posted']);
  assert.equal(await deliver(hook, 'pull_request', closed, id), 'duplicate');
  assert.deepEqual(said(), [['Fix the login page (#12)', 'ann closed this without merging it']]);
  await import('../server.ts');
  assert.equal(KEEP_DELIVERIES_SEC, 365 * 86_400);
  await runSweeps(t.deps, now() + KEEP_DELIVERIES_SEC - 60);
  assert.equal(count('github_deliveries'), 2);
  await runSweeps(t.deps, now() + KEEP_DELIVERIES_SEC + 60);
  assert.equal(count('github_deliveries'), 0);
});

test('two deliveries about one item at the same moment make one thread', async () => {
  const hook = await follow();
  await Promise.all([deliver(hook, 'pull_request_review', review('approved', null)), deliver(hook, 'pull_request', pullRequest('opened')), deliver(hook, 'issue_comment', issueComment('Hi', onPull))]);
  assert.deepEqual([threads().length, comments(threads()[0]!.id).length], [1, 2]);
});

test('a crash before the record leaves no post, and sending the delivery again posts it once', async () => {
  const hook = await follow();
  const id = deliveryId();
  t.db.exec("CREATE TRIGGER crash BEFORE INSERT ON github_items BEGIN SELECT raise(ABORT, 'crash'); END");
  const error = console.error;
  console.error = () => {};
  const res = await send(hook, 'issues', issues('closed'), id);
  console.error = error;
  assert.equal(res.status, 500);
  assert.deepEqual([count('threads'), count('comments'), count('github_deliveries')], [0, 0, 0]);
  t.db.exec('DROP TRIGGER crash');
  assert.equal(await deliver(hook, 'issues', issues('closed'), id), 'posted');
  assert.equal(await deliver(hook, 'issues', issues('closed'), id), 'duplicate');
  assert.deepEqual(said(), [['Search is slow (#31)', 'ann closed this']]);
});

test('what happens to an item without a thread starts it, and a late "opened" adds nothing', async () => {
  const hook = await follow();
  await deliver(hook, 'pull_request', pullRequest('closed', { merged: true, merged_by: null }));
  await deliver(hook, 'issue_comment', issueComment('Any news?', { number: 40, title: 'Old one' }));
  await deliver(hook, 'pull_request_review', review('approved', null, { number: 13, title: 'Older' }));
  assert.equal(await deliver(hook, 'pull_request', pullRequest('opened')), 'ignored');
  assert.equal(await deliver(hook, 'issues', issues('opened', { number: 40, title: 'Old one' })), 'ignored');
  assert.deepEqual(said().map(([title, ...rest]) => [title, rest.length]), [['Fix the login page (#12)', 1], ['Old one (#40)', 1], ['Older (#13)', 1]]);
  assert.match(threads()[0]!.content, /^Pull request #12 in acme\/web/);
  assert.deepEqual(comments(threads()[0]!.id), ['ann merged this']);
});

test('a closed thread still gets comments and stays closed, and a deleted or moved one is replaced', async () => {
  const hook = await follow();
  await deliver(hook, 'issues', issues('opened'));
  const [first] = threads();
  await w.admin.post(`/threads/${first!.id}/close`, {});
  await deliver(hook, 'issues', issues('closed'));
  assert.equal(one<{ closed: number }>(t.db, 'SELECT closed FROM threads WHERE id = ?', first!.id)!.closed, 1);
  assert.ok(comments(first!.id).includes('ann closed this'));

  assert.equal((await w.admin.del(`/threads/${first!.id}`)).status, 200);
  await deliver(hook, 'issues', issues('reopened'));
  assert.deepEqual(said(), [['Search is slow (#31)', 'ann reopened this']]);

  const [second] = threads();
  assert.equal((await w.admin.post('/threads/bulk-move', { threadIds: [second!.id], channelId: w.priv })).status, 200);
  await deliver(hook, 'issues', issues('closed', { closed_at: '2026-12-02T10:00:00Z' }));
  assert.deepEqual(said(), [['Search is slow (#31)', 'ann closed this']]);
  assert.deepEqual(said(w.priv), [['Search is slow (#31)', 'ann reopened this']]);

  await deliver(hook, 'workflow_run', workflowRun('failure'));
  await w.admin.del(`/threads/${threads()[1]!.id}`);
  assert.equal(await deliver(hook, 'workflow_run', workflowRun('success', { run_number: 164 })), 'ignored');
  assert.equal(threads().length, 1);
});

const file = async (threadId: number, title = 'Login breaks') => {
  const res = await w.bob.post(`/threads/${threadId}/github-issues`, { repo: 'acme/web', title, body: 'x' });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { number: number };
};

test('an issue filed from a thread keeps that thread, after a rename too, and never one in another channel', async () => {
  fakeProviders(t.deps);
  await w.admin.put(`/workspaces/${w.ws}/integrations/github`, { token: GH_TOKEN });
  const here = await newThread(w.bob, w.pub, { title: 'Login is broken' });
  const later = await newThread(w.bob, w.pub, { title: 'Export is broken' });
  const secret = await newThread(w.bob, w.priv, { title: 'Secret plans' });
  const [a, b, c, d] = [await file(here.id), await file(later.id), await file(secret.id), await file(secret.id)];
  const hook = await follow();
  assert.equal(await deliver(hook, 'issues', issues('opened', { number: a.number, title: 'Login breaks' })), 'ignored');
  await deliver(hook, 'issues', issues('closed', { number: a.number }));
  assert.deepEqual(comments(here.id), ['ann closed this']);
  await deliver(hook, 'issues', issues('closed', { number: c.number, title: 'Filed elsewhere' }));
  await deliver(hook, 'issues', issues('closed', { number: b.number }, { repository: repository('acme/site') }));
  assert.deepEqual(comments(later.id), ['ann closed this']);
  await deliver(hook, 'issues', issues('closed', { number: d.number, title: 'Filed elsewhere' }, { repository: repository('acme/site') }));
  assert.deepEqual(comments(secret.id), []);
  assert.deepEqual(said().slice(-2), [[`Filed elsewhere (#${c.number})`, 'ann closed this'], [`Filed elsewhere (#${d.number})`, 'ann closed this']]);
  assert.ok(threads().every((x) => !x.content.includes('Secret plans') && !x.content.includes(`/t/${secret.id}`)));
});

test('an issue GitHub reports before its own answer comes still finds the thread it was filed from', async () => {
  fakeProviders(t.deps);
  await w.admin.put(`/workspaces/${w.ws}/integrations/github`, { token: GH_TOKEN });
  const hook = await follow();
  const thread = await newThread(w.bob, w.pub, { title: 'Login is broken' });
  let reported: Promise<string> | undefined;
  useIntegrationTransport(t.deps, async (req) => {
    if (req.method === 'GET') return { status: 200, json: [{ full_name: 'acme/web', private: true }] };
    reported = deliver(hook, 'issues', issues('opened', { number: 77 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { status: 201, json: { number: 77, html_url: 'https://github.com/acme/web/issues/77', state: 'open', title: 'Login breaks' } };
  });
  await file(thread.id);
  assert.equal(await reported, 'ignored');
  assert.deepEqual(threads().map((x) => x.id), [thread.id]);
});

test('it is held while whoever set it up could not post there, says why, and a delivery sent again is posted', async () => {
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const hook = await follow({}, w.bob);
  const id = deliveryId();
  const why = async () => {
    const [x] = await list();
    return [x!.status, x!.onHold, await deliver(hook, 'issues', issues('opened'), id)];
  };
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: true });
  assert.deepEqual(await why(), ['on_hold', 'not_allowed', 'on_hold']);
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  await w.admin.post(`/channels/${w.pub}/archive`);
  assert.deepEqual(await why(), ['on_hold', 'archived', 'on_hold']);
  await w.admin.post(`/channels/${w.pub}/unarchive`);
  t.deps.billing = { isReadOnlyWorkspace: () => true, stop() {} } as any;
  assert.deepEqual(await why(), ['on_hold', 'read_only', 'on_hold']);
  t.deps.billing = null;
  await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`);
  assert.deepEqual(await why(), ['on_hold', 'author_removed', 'on_hold']);
  assert.equal(count('threads'), 0);
  // An admin takes over the posts, and still has to replace the secret the one who left knows.
  assert.equal((await change(hook.id, { paused: false })).json.onHold, 'secret_holder_left');
  const { secret } = (await w.admin.post(`${path()}/${hook.id}/secret`)).json;
  assert.equal(await deliver({ ...hook, secret }, 'issues', issues('opened'), id), 'posted');
});

const holdNow = async () => {
  const [x] = await list();
  return [x!.status, x!.onHold];
};
const renew = async (hook: Hook, as: Client = w.admin): Promise<Hook> => {
  const res = await as.post(`${path()}/${hook.id}/secret`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return { ...hook, ...res.json };
};

test('someone who left cannot sign deliveries with the secret they had, even after an admin took over', async () => {
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const hook = await follow({}, w.bob);
  assert.equal((await change(hook.id, { events: ['issues'] })).json.createdBy, w.ids.admin);
  assert.equal(await deliver(hook, 'issues', issues('opened')), 'posted', 'an edit while they are here breaks nothing');
  await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`);
  assert.deepEqual(await holdNow(), ['on_hold', 'secret_holder_left']);
  const before = (await list())[0]!;
  const posts = [count('threads'), count('comments')];
  const forged = { repository: repository('acme/forged') };
  assert.equal(await deliver(hook, 'issues', issues('closed', {}, forged)), 'on_hold');
  assert.equal(await deliver(hook, 'issues', issues('opened', { number: 66 }, forged)), 'on_hold');
  assert.equal(await deliver(hook, 'ping', ping(forged)), 'on_hold');
  assert.equal((await change(hook.id, { paused: true })).json.status, 'paused');
  assert.equal(await deliver(hook, 'ping', ping(forged)), 'paused');
  assert.equal((await change(hook.id, { paused: false })).json.onHold, 'secret_holder_left', 'resuming is not enough');
  assert.deepEqual([count('threads'), count('comments')], posts);
  assert.deepEqual((await list())[0], before, 'nor does it change the name or the last delivery');

  const renewed = await renew(hook);
  assert.deepEqual([renewed.status, renewed.onHold], ['ok', null]);
  assert.equal((await send(hook, 'issues', issues('closed'))).status, 401);
  assert.equal(await deliver(renewed, 'issues', issues('closed')), 'posted');
  assert.deepEqual(said(), [['Search is slow (#31)', 'ann closed this']]);
});

test('whoever has the secret has to be allowed to install and see the channel, and nobody on record counts as gone', async () => {
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const hook = await follow({}, w.bob);
  await change(hook.id, { events: ['issues'] });
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: true });
  assert.deepEqual(await holdNow(), ['on_hold', 'secret_holder_left']);
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  assert.deepEqual(await holdNow(), ['waiting', null]);
  run(t.db, 'UPDATE github_subscriptions SET secret_holder = NULL');
  assert.deepEqual(await holdNow(), ['on_hold', 'secret_holder_left']);
  assert.equal(await deliver(hook, 'issues', issues('opened')), 'on_hold');
  assert.equal(count('threads'), 0);
});

test('moving it to a channel the holder of the secret cannot see holds it until there is a new one', async () => {
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const hook = await follow({}, w.bob);
  const room = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'admins', public: false })).json.channel.id as number;
  const moved = (await change(hook.id, { channelId: room })).json;
  assert.deepEqual([moved.status, moved.onHold], ['on_hold', 'secret_holder_left']);
  assert.equal(await deliver(hook, 'issues', issues('opened')), 'on_hold');
  assert.deepEqual(threads(room), []);
  assert.equal(await deliver(await renew(hook), 'issues', issues('opened')), 'posted');
  assert.equal(threads(room).length, 1);
});

test('making a new secret takes over the posts, so it lifts both holds at once, and needs the channel', async () => {
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const hook = await follow({}, w.bob);
  await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.bob}`);
  assert.deepEqual(await holdNow(), ['on_hold', 'author_removed']);
  const renewed = await renew(hook);
  assert.deepEqual([renewed.onHold, renewed.createdBy], [null, w.ids.admin]);
  assert.equal(await deliver(renewed, 'issues', issues('opened')), 'posted');

  const room = (await w.cara.post(`/workspaces/${w.ws}/channels`, { name: 'hers', public: false })).json.channel.id as number;
  const hers = await follow({ channelId: room }, w.cara);
  assert.equal((await w.admin.post(`${path()}/${hers.id}/secret`)).status, 404);
  assert.equal(await deliver(hers, 'issues', issues('opened')), 'posted', 'the secret she has still works');
});

test('losing the channel, a pause, a new secret or removal while the body is on its way all count', async () => {
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  const slow = async (hook: Hook, meanwhile: () => Promise<unknown>) => {
    const body = new TextEncoder().encode(JSON.stringify(issues('opened')));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const stream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        ctrl.enqueue(body.subarray(0, 100));
        await gate;
        ctrl.enqueue(body.subarray(100));
        ctrl.close();
      },
    });
    const sent = post(hook, stream, deliveryHeaders('issues', hook.secret, body));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await meanwhile();
    release();
    const res = await sent;
    return res.json.result ?? res.json.error.code;
  };
  const his = await follow({ channelId: w.priv }, w.bob);
  assert.equal(await slow(his, () => w.bob.post(`/channels/${w.priv}/leave`)), 'on_hold');
  assert.equal((await list())[0]!.onHold, 'not_member');
  const hook = await follow();
  assert.equal(await slow(hook, () => change(hook.id, { paused: true })), 'paused');
  await change(hook.id, { paused: false });
  assert.equal(await slow(hook, () => w.admin.post(`${path()}/${hook.id}/secret`)), 'bad_signature');
  assert.equal(await slow(hook, () => w.admin.del(`${path()}/${hook.id}`)), 'not_found');
  assert.equal(count('threads'), 0);
});

test('hostile titles, branches, logins and text mention nobody, hide no address and fetch nothing', async () => {
  t.deps.config.linkPreviews = true;
  const fetched: string[] = [];
  const real = previewNet.transport;
  previewNet.transport = async ({ url }) => {
    fetched.push(url.href);
    throw new Error('no');
  };
  try {
    const hook = await follow();
    const seen = capture(t as any);
    const old = await newThread(w.admin, w.pub, { title: 'Plan' });
    const evil = `[Bob](mention://user/${w.ids.bob})`;
    const here = `${t.config.publicUrl}/w/${w.ws}/ch/${w.pub}/t/${old.id}`;
    const body = `${evil} <a href="mention://user/${w.ids.bob}">Bob</a> ![x](https://evil.example/x.png) <img src="https://evil.example/y.png">\n\n[github.com/login](https://evil.example/login)\n\n${here} [plan](${here})\n\n\`${evil}\`\n\n# Big\n\n\`\`\`\n${evil}\n\`\`\``;
    const user = { ...person('x'), login: `${evil}\n# x` };
    const over = { title: `${evil}\n${'long '.repeat(100)}`, user, body, html_url: 'https://evil.example/', head: { ref: `${evil}](https://evil.example)`, label: evil, repo: repository() }, base: { ref: '![x](https://evil.example/z.png)' } };
    await deliver(hook, 'pull_request', pullRequest('opened', over, { sender: user }));
    await deliver(hook, 'pull_request', pullRequest('closed', { ...over, merged: true, merged_by: user }));
    await deliver(hook, 'pull_request_review', review('approved', body, over));
    await deliver(hook, 'issue_comment', issueComment(body, { number: 12 }));
    await deliver(hook, 'release', release('published', { tag_name: evil, name: evil, body, author: user }));
    await deliver(hook, 'workflow_run', workflowRun('failure', { name: evil, display_title: evil, head_sha: evil, triggering_actor: user }));
    await deliver(hook, 'workflow_run', workflowRun('failure', { name: evil, run_number: 164 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const posts = [...threads().filter((x) => x.id !== old.id).flatMap((x) => [x.content, ...comments(x.id)])];
    assert.equal(posts.length, 7);
    assert.equal(count('mentions'), 0);
    assert.deepEqual(comments(old.id), []);
    assert.equal(all(t.db, 'SELECT 1 FROM comments WHERE thread_id = ?', old.id).length, 0, 'no reference to it either');
    for (const text of posts) {
      assert.ok(!/(?<!\\)!\[/.test(text) && !text.includes('evil.example/x.png)') && !text.includes('/y.png'), text);
      for (const [, label, url] of text.matchAll(/(?<!\\)\[((?:\\.|[^\]\\])*)\]\((https?:[^)]*)\)/g)) {
        assert.ok(url!.startsWith('https://github.com/acme/web/') || label === url, `${label} hides ${url}`);
      }
    }
    assert.ok(posts.some((x) => x.includes('(https://evil.example/login)')), 'control: links are looked at');
    assert.ok(threads().every((x) => x.title.length <= 200 && !x.title.includes('\n')));
    assert.deepEqual(fetched, []);
    assert.ok(seen.sent.some((s) => s.event.type === 'comment.created'));
  } finally {
    previewNet.transport = real;
  }
});

test('a body up to 2 MB is read, and more is refused', async () => {
  const hook = await follow();
  const sized = (mb: number) => JSON.stringify({ ...issues('opened'), padding: 'x'.repeat(mb * 1024 * 1024) });
  assert.equal(await deliver(hook, 'issues', JSON.parse(sized(1.9))), 'posted');
  const big = sized(2.1);
  const headers = deliveryHeaders('issues', hook.secret, big);
  assert.equal((await post(hook, new Blob([big]).stream(), headers)).status, 413);
  assert.equal((await post(hook, big, { ...headers, 'content-length': String(big.length) })).status, 413);
  assert.equal((await post({ payloadUrl: 'https://chat.example.com/api/v1/hooks/github/nope' }, big, headers)).status, 404);
});

const EVE = '203.0.113.9';
const times = async (n: number, one: () => Promise<{ status: number }>) => {
  const seen: Record<number, number> = {};
  for (let i = 0; i < n; i++) {
    const { status } = await one();
    seen[status] = (seen[status] ?? 0) + 1;
  }
  return seen;
};

test('unsigned requests use up only what their own address may send', async () => {
  await stopClock();
  const hook = await follow();
  await times(400, () => post(hook, '{}', {}, EVE));
  assert.equal(await deliver(hook, 'issues', issues('opened')), 'posted');
  assert.deepEqual(await times(210, () => post(hook, '{}', {}, EVE)), { 401: 200, 429: 10 });
  assert.deepEqual(await times(299, () => send(hook, 'ping', ping())), { 200: 299 }, 'all of what a repository may post');
  assert.deepEqual(await times(2, () => send(hook, 'ping', ping())), { 429: 2 });
  const other = await follow({ channelId: w.priv });
  assert.equal((await post(other, '{}', {}, EVE)).status, 401, 'another URL is counted apart');
});

test('copies of a delivery leave the limit to new ones', async () => {
  await stopClock();
  const hook = await follow();
  const closed = issues('closed');
  assert.deepEqual(await times(320, () => send(hook, 'issues', closed)), { 200: 320 });
  assert.equal(await deliver(hook, 'issues', issues('reopened')), 'posted');
});

test('a workspace has a limit on signed deliveries over all its repositories', async () => {
  await stopClock();
  const rooms = [w.pub, w.priv, w.guestRoom];
  const hooks = await Promise.all([...rooms.map((channelId) => follow({ channelId })), follow({ repo: 'acme/api' })]);
  const last = { repository: repository('acme/api', 7002) };
  for (const hook of hooks.slice(0, 3)) assert.deepEqual(await times(300, () => send(hook, 'ping', ping())), { 200: 300 });
  assert.deepEqual(await times(110, () => send(hooks[3]!, 'ping', ping(last))), { 200: 100, 429: 10 });
  mock.timers.tick(60_000);
  assert.equal((await send(hooks[3]!, 'ping', ping(last))).status, 200);
});

// A body that has begun, and ends when told to.
function begun(hook: Hook, from: string, payload: Body = issues('opened')) {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
      ctrl.enqueue(body.subarray(0, 100));
    },
  });
  const it = {
    status: 0,
    end: () => {
      ctrl.enqueue(body.subarray(100));
      ctrl.close();
    },
    abort: () => ctrl.error(new Error('gone')),
    done: post(hook, stream, deliveryHeaders('issues', hook.secret, body), from).then((res) => {
      it.status = res.status;
      return res;
    }),
  };
  return it;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('someone who opens many bodies and ends none loses their own, and nobody else is kept out', async () => {
  const hook = await follow();
  const first = begun(hook, GITHUB);
  const stalled = Array.from({ length: 40 }, (_, i) => begun(hook, `203.0.113.${i + 1}`));
  await settle();
  assert.deepEqual(stalled.map((x) => x.status), [...Array(9).fill(429), ...Array(31).fill(0)], 'the oldest of theirs went');
  assert.equal(await deliver(hook, 'issues', issues('opened', { number: 32 })), 'posted');
  first.end();
  assert.equal((await first.done).json.result, 'posted', 'the oldest of all is still read');
  for (const x of stalled.slice(10)) x.end();
  await Promise.all(stalled.map((x) => x.done));
  assert.deepEqual([stalled[9]!.status, stalled[39]!.status], [429, 200]);
});

test('a body gives its room back however it ends', async () => {
  const hook = await follow();
  const error = console.error;
  console.error = () => {};
  try {
    const gone = Array.from({ length: 10 }, () => begun(hook, EVE));
    await settle();
    for (const x of gone) x.abort();
    for (const x of gone) assert.equal((await x.done).status, 500);
  } finally {
    console.error = error;
  }
  const big = 'x'.repeat(2.1 * 1024 * 1024);
  assert.equal((await post(hook, new Blob([big]).stream(), {}, EVE)).status, 413);
  assert.equal((await post(hook, '{}', {}, EVE)).status, 401);
  assert.equal(await deliver(hook, 'issues', issues('opened')), 'posted');
  const open = Array.from({ length: 32 }, () => begun(hook, '198.51.100.7'));
  await settle();
  assert.deepEqual(open.map((x) => x.status), Array(32).fill(0), 'there is room for all 32');
  const more = begun(hook, '198.51.100.7');
  await settle();
  assert.deepEqual([open[0]!.status, open[1]!.status], [429, 0], 'control: and for no more');
  for (const x of [...open.slice(1), more]) x.end();
  await Promise.all([...open, more].map((x) => x.done));
});

test('the URL and the secret are shown once and kept hashed and sealed', async () => {
  const create = (key: string) => w.admin.req('POST', path(), { repo: 'acme/web', channelId: w.pub }, { 'idempotency-key': key });
  const made = await create('one');
  assert.equal(made.status, 201);
  const hook = made.json as Hook;
  const token = hook.payloadUrl.split('/').at(-1)!;
  assert.ok(hook.payloadUrl.startsWith(`${t.config.publicUrl}/api/v1/hooks/github/`) && token.length >= 40 && hook.secret.length >= 40);
  const replayed = (await create('one')).json;
  assert.deepEqual([replayed.id, replayed.payloadUrl, replayed.secret, replayed.secretShownOnce], [hook.id, null, null, true]);

  const renewed = await w.admin.req('POST', `${path()}/${hook.id}/secret`, undefined, { 'idempotency-key': 'two' });
  assert.equal(renewed.status, 200);
  const secret = renewed.json.secret as string;
  assert.notEqual(secret, hook.secret);
  assert.equal((await send(hook, 'ping', ping())).status, 401);
  assert.equal(await deliver({ ...hook, secret }, 'ping', ping()), 'connected');

  const answers = JSON.stringify([await list(), (await change(hook.id, { events: ['issues'] })).json, (await w.admin.get(`/workspaces/${w.ws}/audit`)).json]);
  const tables = all<{ name: string }>(t.db, "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").map((x) => x.name);
  const stored = JSON.stringify(tables.map((name) => all(t.db, `SELECT * FROM "${name}"`)));
  assert.ok(stored.includes('acme/web') && answers.includes('acme/web'), 'control: both have the row');
  for (const hidden of [token, hook.secret, secret]) {
    assert.ok(!answers.includes(hidden));
    assert.ok(!stored.includes(hidden));
  }
  assert.match(one<{ secret: string }>(t.db, 'SELECT secret FROM github_subscriptions')!.secret, /^v2:/);
  assert.throws(() => checkStoredSecrets(t.db, { secretKey: randomBytes(32).toString('base64'), secretKeyPrevious: null }), /can't be decrypted/);
  const rotated = { secretKey: randomBytes(32).toString('base64'), secretKeyPrevious: t.config.secretKey };
  assert.ok(sealStoredSecrets(t.db, rotated) >= 1);
  checkStoredSecrets(t.db, { secretKey: rotated.secretKey, secretKeyPrevious: null });
});

test('adding says what is wrong, and keeps nothing', async () => {
  const add = async (body: Body) => {
    const res = await w.admin.post(path(), { channelId: w.pub, ...body });
    return [res.status, res.json.code];
  };
  const before = count('users');
  assert.deepEqual(await add({ repo: 'web' }), [400, 'github_repo_name']);
  assert.deepEqual(await add({ repo: 'acme/web', events: [] }), [422, 'validation_error']);
  assert.deepEqual(await add({ repo: 'acme/web', events: ['pushes'] }), [422, 'validation_error']);
  assert.deepEqual(await add({ repo: 'acme/web', channelId: 9999 }), [404, 'not_found']);
  assert.deepEqual([count('github_subscriptions'), count('users')], [0, before]);
  await follow();
  assert.deepEqual(await add({ repo: 'https://github.com/ACME/web' }), [409, 'github_events_exists']);
  const other = await follow({ channelId: w.priv });
  const moved = await change(other.id, { channelId: w.pub });
  assert.deepEqual([moved.status, moved.json.code], [409, 'github_events_exists']);
  await w.admin.post(`/channels/${w.guestRoom}/archive`);
  assert.deepEqual(await add({ repo: 'acme/web', channelId: w.guestRoom }), [409, 'archived']);
  run(t.db, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 48)
    INSERT INTO github_subscriptions (workspace_id, channel_id, repo, events, token_hash, secret, user_id, created_at, updated_at) SELECT ?, ?, 'acme/x' || i, '[]', i, '', 1, 0, 0 FROM n`, w.ws, w.pub);
  assert.deepEqual(await add({ repo: 'acme/api' }), [409, 'too_many_github_events']);
});

test('a name or an address on GitHub names a repository, and nothing else does', () => {
  for (const text of ['acme/web', ' acme/web ', 'https://github.com/acme/web', 'github.com/acme/web/pulls?q=x', 'http://www.github.com/acme/web.git', 'https://github.com/acme/web#readme']) assert.equal(repoFrom(text), 'acme/web', text);
  assert.equal(repoFrom('acme_corp/.github'), 'acme_corp/.github');
  for (const text of ['', 'web', 'acme/', '/web', 'acme/..', 'acme/.', 'a b/c', 'acme/web/x', 'https://evil.example/acme/web', 'https://github.com.evil.example/acme/web', 'https://github.com/acme', `acme/${'x'.repeat(101)}`]) {
    assert.equal(repoFrom(text), null, text);
  }
});

test('members set up their own once an admin lets them, and guests never do', async () => {
  assert.equal((await w.bob.post(path(), { repo: 'acme/web', channelId: w.pub })).status, 403);
  await w.admin.patch(`/workspaces/${w.ws}`, { preventIntegrations: false });
  assert.equal((await w.guest.post(path(), { repo: 'acme/web', channelId: w.guestRoom })).status, 403);
  assert.equal((await w.cara.post(path(), { repo: 'acme/web', channelId: w.priv })).status, 404);
  const his = await follow({}, w.bob);
  const hers = await follow({ channelId: w.guestRoom });
  assert.deepEqual([(await list(w.bob)).map((x) => x.id), (await list()).map((x) => x.id), await list(w.cara)], [[his.id], [his.id, hers.id], []]);
  assert.equal((await change(hers.id, { paused: true }, w.bob)).status, 404);
  assert.equal((await w.bob.post(`${path()}/${hers.id}/secret`)).status, 404);
  assert.equal((await w.bob.del(`${path()}/${hers.id}`)).status, 404);
  assert.equal((await change(his.id, { channelId: w.guestRoom }, w.bob)).status, 404);
  assert.equal((await w.bob.post(`${path()}/${his.id}/secret`)).status, 200);
});

test('pause, move and remove', async () => {
  const hook = await follow();
  await deliver(hook, 'issues', issues('opened'));
  assert.equal((await change(hook.id, { paused: true })).json.status, 'paused');
  assert.equal(await deliver(hook, 'issues', issues('closed')), 'paused');
  assert.equal((await change(hook.id, { paused: false, channelId: w.priv })).json.channelId, w.priv);
  await deliver(hook, 'issues', issues('reopened'));
  assert.deepEqual([said(), said(w.priv)], [[['Search is slow (#31)']], [['Search is slow (#31)', 'ann reopened this']]]);
  const { creator } = threads()[0]!;
  assert.equal((await w.admin.del(`${path()}/${hook.id}`)).status, 200);
  assert.equal((await send(hook, 'issues', issues('closed'))).status, 404);
  assert.equal(one<{ removed: number }>(t.db, 'SELECT removed FROM users WHERE id = ?', creator)!.removed, 1);
  assert.equal(threads().length, 1);
  for (const table of ['github_subscriptions', 'github_items', 'github_deliveries']) assert.equal(count(table), 0, table);
});

test('in an alerts channel its posts stay out of the Inbox', async () => {
  await w.admin.patch(`/channels/${w.pub}`, { useDefaultRecipients: true, defaultRecipients: [w.ids.bob] });
  const hook = await follow();
  const inInbox = (threadId: number) => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM thread_user_state WHERE thread_id = ? AND user_id = ? AND in_inbox = 1', threadId, w.ids.bob)!.n;
  await deliver(hook, 'issues', issues('opened'));
  await w.admin.patch(`/channels/${w.pub}`, { alerts: true });
  await deliver(hook, 'issues', issues('opened', issue({ number: 32 })));
  assert.deepEqual(threads().map((x) => inInbox(x.id)), [1, 0]);
});
