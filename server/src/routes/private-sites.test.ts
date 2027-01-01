import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, one, run } from '../db/db.ts';
import { snapshotWorkspace } from '../services/export.ts';
import type { Transport, UpstreamResponse } from '../services/image-proxy.ts';
import { linkPreviewsIdle, previewLimits, previewNet, PRIVATE_FRESH_SECONDS } from '../services/link-preview.ts';
import type { Lookup } from '../services/ssrf.ts';
import { sealStoredSecrets } from '../services/stored-secrets.ts';
import type { Client } from '../testing.ts';
import { capture, comment, newThread, world } from './threads.testkit.ts';

// Pages come from a fake transport: nothing leaves the machine. The help desk shows a ticket to
// whoever sends its token and a sign-in page to everyone else.

const DESK = 'https://desk.example.com';
const TICKET = `${DESK}/tickets/7`;
const TOKEN = 'made.up.token.for.these.tests';
const MAIL_SECRET = ['inbound', 'email', 'shared', 'value', '0123456789'].join('-');

const saved = { ...previewNet };
const keys = { secretKey: randomBytes(32).toString('base64'), secretKeyPrevious: null };
let t: ReturnType<typeof makeApiApp>;
let w: Awaited<ReturnType<typeof world>>;
let calls: { url: string; auth: string | undefined }[];
let answer: (url: URL, auth: string | undefined) => { status?: number; headers?: Record<string, string>; html?: string };
let gate: Promise<void> | null;

const head = (title: string) => `<head><meta property="og:title" content="${title}"><meta property="og:description" content="Checkout fails"><meta property="og:site_name" content="Desk"></head>`;
const desk: typeof answer = (url, auth) => ({ html: head(url.origin === DESK && auth === `Bearer ${TOKEN}` ? `Ticket ${url.pathname.split('/').at(-1)}` : 'Sign in') });
const lookup: Lookup = async (host) => [{ address: host === 'inside.example.com' ? '10.1.2.3' : '93.184.215.14', family: 4 }];
const transport: Transport = async ({ url, headers }) => {
  calls.push({ url: url.href, auth: headers.authorization });
  const a = answer(url, headers.authorization);
  if (gate) await gate;
  return {
    status: a.status ?? 200, headers: { 'content-type': 'text/html', ...a.headers }, body: (async function* () { yield Buffer.from(a.html ?? ''); })(), destroy: () => {},
  } satisfies UpstreamResponse;
};

const sites = (ws = w.ws) => `/workspaces/${ws}/integrations/private-sites`;
const connect = async (origin = DESK, client: Client = w.admin, ws = w.ws) => {
  const res = await client.post(sites(ws), { name: 'Help desk', origin, token: TOKEN });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { id: number };
};
const cardOf = (table: string, id: number) => JSON.parse(one<{ p: string | null }>(t.db, `SELECT link_preview AS p FROM ${table} WHERE id = ?`, id)!.p ?? 'null');
const titleAfter = async (post: () => Promise<{ id: number }>, table = 'threads'): Promise<string | undefined> => {
  const { id } = await post();
  await linkPreviewsIdle();
  return cardOf(table, id)?.title;
};
const privateCalls = () => calls.filter((c) => c.auth !== undefined);

beforeEach(async () => {
  t = makeApiApp({ linkPreviews: true, inboundEmailDomain: 'in.example.com', inboundEmailSecret: MAIL_SECRET, ...keys });
  calls = [];
  answer = desk;
  gate = null;
  previewLimits.perWorkspace.namespaces.clear();
  Object.assign(previewNet, { lookup, transport, timeoutMs: 1000 });
  w = await world(t as never);
});
afterEach(async () => {
  await linkPreviewsIdle();
  Object.assign(previewNet, saved);
  t.cleanup();
});

test('an admin adds, lists and removes private sites, one per origin', async () => {
  const added = await w.admin.post(sites(), { name: ' Help desk ', origin: 'HTTPS://Desk.Example.com:443/', token: ` ${TOKEN} ` });
  assert.equal(added.status, 201);
  assert.deepEqual(Object.keys(added.json).sort(), ['createdAt', 'createdBy', 'id', 'name', 'object', 'origin', 'workspaceId']);
  assert.deepEqual([added.json.name, added.json.origin, added.json.createdBy], ['Help desk', DESK, w.ids.admin]);
  const again = await w.admin.post(sites(), { name: 'Again', origin: DESK, token: TOKEN });
  assert.deepEqual([again.status, again.json.code], [409, 'private_site_exists']);
  await connect('https://desk.example.com:8443');
  assert.deepEqual((await w.admin.get(sites())).json.data.map((s: any) => s.origin), [DESK, 'https://desk.example.com:8443']);

  for (const origin of [TICKET, `${DESK}/?a=1`, `${DESK}/#a`, 'https://me:pw@desk.example.com', 'http://desk.example.com', 'ftp://desk.example.com', 'desk.example.com', 'https://10.0.0.5', 'https://127.0.0.1:3000', 'https://[::1]']) {
    const res = await w.admin.post(sites(), { name: 'Bad', origin, token: TOKEN });
    assert.deepEqual([res.status, res.json.code], [400, 'private_site_address'], origin);
  }

  assert.equal((await w.admin.del(`${sites()}/${added.json.id}`)).status, 200);
  assert.equal((await w.admin.del(`${sites()}/${added.json.id}`)).status, 404);
  assert.equal((await w.admin.get(sites())).json.data.length, 1);
});

test('members, guests, other teams’ admins and agents can’t see or change them', async () => {
  const site = await connect();
  for (const client of [w.bob, w.guest]) {
    assert.equal((await client.get(sites())).status, 403);
    assert.equal((await client.post(sites(), { name: 'x', origin: 'https://x.example.com', token: TOKEN })).status, 403);
    assert.equal((await client.del(`${sites()}/${site.id}`)).status, 403);
  }
  const other = (await w.bob.post('/workspaces', { name: 'Side' })).json.workspace.id as number;
  assert.equal((await w.bob.del(`${sites(other)}/${site.id}`)).status, 404);
  const agent = (await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot' })).json.agent?.id
    ?? one<{ id: number }>(t.db, "SELECT id FROM users WHERE kind = 'agent'")!.id;
  run(t.db, "UPDATE workspace_users SET role = 'ADMIN' WHERE user_id = ?", agent);
  const bearer = t.mint(agent, { kind: 'agk', scopes: ['apps:admin'], workspaceId: w.ws } as never);
  for (const [method, url] of [['GET', sites()], ['POST', sites()], ['DELETE', `${sites()}/${site.id}`]] as const) {
    const res = await t.app.request(`/api/v1${url}`, {
      method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, ...(method === 'POST' && { body: JSON.stringify({ name: 'x', origin: 'https://x.example.com', token: TOKEN }) }),
    });
    assert.equal(res.status, 403, method);
  }
  assert.equal(all(t.db, 'SELECT 1 FROM private_sites').length, 1);
});

test('a thread, comment and message by members get the page behind the sign-in', async () => {
  await connect();
  const thread = await newThread(w.bob, w.pub, { content: `Look: ${TICKET}` });
  const c = await comment(w.admin, thread.id, { content: `${DESK}/tickets/8` });
  const conv = (await w.bob.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.cara] })).json.conversation;
  const msg = (await w.bob.post(`/conversations/${conv.id}/messages`, { content: `${DESK}/tickets/9` })).json.message;
  await linkPreviewsIdle();
  assert.deepEqual((await w.cara.get(`/threads/${thread.id}`)).json.thread.linkPreview,
    { url: TICKET, title: 'Ticket 7', description: 'Checkout fails', siteName: 'Desk', imageUrl: null });
  assert.equal(cardOf('comments', c.id).title, 'Ticket 8');
  assert.equal((await w.cara.get(`/conversations/${conv.id}/messages`)).json.messages.at(-1).linkPreview.title, 'Ticket 9');
  assert.ok(msg.id);
  assert.deepEqual(calls.map((x) => x.auth), Array(3).fill(`Bearer ${TOKEN}`));
});

test('the token goes to the exact origin only', async () => {
  await connect();
  const others = ['https://desk.example.com:8443/tickets/7', 'https://a.desk.example.com/tickets/7', 'https://example.com/tickets/7', 'https://desk.example.com.example.org/tickets/7', 'https://desk.example.com@example.org/tickets/7'];
  for (const url of others) await newThread(w.bob, w.pub, { content: url });
  await linkPreviewsIdle();
  assert.equal(calls.length, others.length - 1, 'every one is fetched as a public page, but the one with a name in it, which the guard refuses');
  assert.deepEqual(privateCalls(), []);
  await newThread(w.bob, w.pub, { content: 'HTTPS://DESK.example.com:443/tickets/7#reply' });
  await linkPreviewsIdle();
  assert.deepEqual(privateCalls(), [{ url: TICKET, auth: `Bearer ${TOKEN}` }]);
});

test('a private site that redirects gives no preview, and nothing follows it', async () => {
  await connect();
  for (const location of ['https://evil.example.org/', '/tickets/8', TICKET]) {
    calls = [];
    answer = (url, auth) => (url.href === TICKET ? { status: 302, headers: { location } } : desk(url, auth));
    assert.equal(await titleAfter(() => newThread(w.bob, w.pub, { content: TICKET })), undefined, location);
    assert.deepEqual(calls, [{ url: TICKET, auth: `Bearer ${TOKEN}` }], location);
  }
});

test('private pages stay out of the shared cache, and other workspaces get the public page', async () => {
  await connect();
  const other = (await w.dan.post('/workspaces', { name: 'Side' })).json.workspace;
  const theirs = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ?', other.id)?.id
    ?? (await w.dan.post(`/workspaces/${other.id}/channels`, { name: 'General' })).json.channel.id as number;

  assert.equal(await titleAfter(() => newThread(w.bob, w.pub, { content: TICKET })), 'Ticket 7');
  assert.deepEqual(all(t.db, 'SELECT url FROM link_previews'), [], 'not written to the shared cache');
  assert.equal(await titleAfter(() => newThread(w.dan, theirs, { content: TICKET })), 'Sign in');
  assert.deepEqual(calls.map((c) => c.auth), [`Bearer ${TOKEN}`, undefined]);
  // The shared cache now has the sign-in page, fresh for days. The team with the site doesn't get it.
  assert.equal(await titleAfter(() => comment(w.bob, 1, { content: TICKET }), 'comments'), 'Ticket 7');
  assert.equal(await titleAfter(() => comment(w.bob, 1, { content: `${DESK}/tickets/8` }), 'comments'), 'Ticket 8');
  assert.deepEqual(all<{ title: string }>(t.db, 'SELECT title FROM link_previews').map((r) => r.title), ['Sign in']);

  // A second team with the same site and token fetches for itself.
  await connect(DESK, w.dan, other.id);
  calls = [];
  assert.equal(await titleAfter(() => newThread(w.dan, theirs, { content: TICKET })), 'Ticket 7');
  assert.equal(calls.length, 1);
});

test('a fetch under way is shared only by posts that may have what it finds', async () => {
  await connect();
  const other = (await w.dan.post('/workspaces', { name: 'Side' })).json.workspace;
  const theirs = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ?', other.id)?.id
    ?? (await w.dan.post(`/workspaces/${other.id}/channels`, { name: 'General' })).json.channel.id as number;
  const third = (await w.cara.post('/workspaces', { name: 'Third' })).json.workspace;
  await connect(DESK, w.cara, third.id);
  const thirds = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ?', third.id)?.id
    ?? (await w.cara.post(`/workspaces/${third.id}/channels`, { name: 'General' })).json.channel.id as number;
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const ids: number[] = [];
  for (const [client, channel] of [[w.bob, w.pub], [w.bob, w.pub], [w.guest, w.guestRoom], [w.dan, theirs], [w.cara, thirds]] as const) {
    ids.push((await newThread(client, channel, { content: TICKET })).id);
    await new Promise((r) => setTimeout(r, 10));
  }
  open();
  await linkPreviewsIdle();
  assert.deepEqual(ids.map((id) => cardOf('threads', id).title), ['Ticket 7', 'Ticket 7', 'Sign in', 'Sign in', 'Ticket 7']);
  assert.deepEqual(calls.map((c) => !!c.auth), [true, false, true], 'one for the team, one public, one for the third team');
});

test('only people who are members or admins reach a private site', async () => {
  await connect();
  const thread = await newThread(w.admin, w.guestRoom, { content: 'Hello' });
  const read = async (id: number, table = 'comments') => {
    await linkPreviewsIdle();
    return cardOf(table, id)?.title;
  };
  const latest = () => one<{ id: number }>(t.db, 'SELECT max(id) AS id FROM comments WHERE system_message IS NULL')!.id;

  assert.equal(await titleAfter(() => comment(w.guest, thread.id, { content: TICKET }), 'comments'), 'Sign in');
  const edited = await comment(w.guest, thread.id, { content: 'x' });
  await w.guest.patch(`/comments/${edited.id}`, { content: TICKET });
  assert.equal(await read(edited.id), 'Sign in', 'an edit by a guest');

  const agent = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot' });
  assert.equal(agent.status, 201, JSON.stringify(agent.json));
  const agentId = one<{ id: number }>(t.db, "SELECT id FROM users WHERE kind = 'agent'")!.id;
  run(t.db, "UPDATE workspace_users SET role = 'USER' WHERE user_id = ?", agentId);
  run(t.db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', w.guestRoom, agentId);
  const bearer = t.mint(agentId, { kind: 'agk', scopes: ['threads:read', 'threads:write'], workspaceId: w.ws } as never);
  const byAgent = await t.app.request(`/api/v1/threads/${thread.id}/comments`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: TICKET }),
  });
  assert.equal(byAgent.status, 201, await byAgent.clone().text());
  assert.equal(await read(latest()), 'Sign in', 'an agent with a member’s role');

  const hook = (await w.admin.post(`/workspaces/${w.ws}/webhooks/incoming`, { name: 'Deploys', channelId: w.guestRoom })).json;
  const posted = await t.app.request(`/api/v1/hooks/${hook.token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: TICKET, title: 'Deploy' }) });
  assert.ok(posted.ok, await posted.clone().text());
  assert.equal(await read(one<{ id: number }>(t.db, 'SELECT max(id) AS id FROM threads')!.id, 'threads'), 'Sign in', 'a webhook');

  // Anyone who knows a thread's address can send mail with a member's name on it.
  const address = (await w.guest.post(`/threads/${thread.id}/email-address`)).json.address as string;
  const mailed = await t.app.request('/api/v1/inbound/email', {
    method: 'POST', headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${MAIL_SECRET}` },
    body: `From: admin@example.com\r\nTo: ${address}\r\nSubject: Re\r\nMessage-ID: <1@mail.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\n${TICKET}`,
  });
  assert.equal(mailed.status, 200);
  assert.equal(one<{ creator: number }>(t.db, 'SELECT creator FROM comments WHERE id = ?', latest())!.creator, w.ids.admin);
  assert.equal(await read(latest()), 'Sign in', 'mail');
  assert.deepEqual(privateCalls(), []);

  // Someone who becomes a guest loses it, and a member still has it.
  assert.equal(await titleAfter(() => comment(w.admin, thread.id, { content: TICKET }), 'comments'), 'Ticket 7');
  run(t.db, "UPDATE workspace_users SET role = 'GUEST' WHERE user_id = ?", w.ids.admin);
  assert.equal(await titleAfter(() => comment(w.admin, thread.id, { content: TICKET }), 'comments'), 'Sign in');
});

test('a removed private preview comes back from the post, never from the shared cache', async () => {
  await connect();
  const thread = await newThread(w.bob, w.pub, { content: TICKET });
  await linkPreviewsIdle();
  const card = (await w.bob.get(`/threads/${thread.id}`)).json.thread.linkPreview;
  assert.equal(card.title, 'Ticket 7');
  // The same address is in the shared cache too, as its sign-in page.
  await newThread(w.guest, w.guestRoom, { content: TICKET });
  await linkPreviewsIdle();
  assert.equal(all(t.db, 'SELECT url FROM link_previews').length, 1);

  assert.equal((await w.bob.del(`/threads/${thread.id}/link-preview`)).json.thread.linkPreview, null);
  assert.equal((await w.cara.get(`/threads/${thread.id}`)).json.thread.linkPreview, null);
  await w.bob.patch(`/threads/${thread.id}`, { content: `still ${TICKET}` });
  await linkPreviewsIdle();
  assert.equal((await w.bob.get(`/threads/${thread.id}`)).json.thread.linkPreview, null);
  assert.deepEqual((await w.bob.post(`/threads/${thread.id}/link-preview`)).json.thread.linkPreview, card);

  // A guest's own card, removed and restored, stays the public one.
  const theirs = one<{ id: number }>(t.db, 'SELECT max(id) AS id FROM threads')!.id;
  await w.guest.del(`/threads/${theirs}/link-preview`);
  assert.equal((await w.guest.post(`/threads/${theirs}/link-preview`)).json.thread.linkPreview.title, 'Sign in');
});

test('a page is read again after ten minutes, a failure with the next post, and never once the site is removed', async () => {
  const site = await connect();
  const post = () => titleAfter(() => newThread(w.bob, w.pub, { content: TICKET }));
  const realNow = Date.now;
  let later = 0;
  Date.now = () => realNow() + later * 1000;
  try {
    answer = () => ({ status: 503 });
    assert.equal(await post(), undefined);
    answer = desk;
    assert.equal(await post(), 'Ticket 7');
    assert.equal(calls.length, 2);
    later = PRIVATE_FRESH_SECONDS - 5;
    await post();
    assert.equal(calls.length, 2);
    later = PRIVATE_FRESH_SECONDS + 5;
    await post();
    assert.equal(calls.length, 3);
  } finally {
    Date.now = realNow;
  }
  const kept = one<{ id: number }>(t.db, 'SELECT max(id) AS id FROM threads')!.id;
  await w.admin.del(`${sites()}/${site.id}`);
  assert.equal(await post(), 'Sign in');
  assert.equal(calls.at(-1)!.auth, undefined);
  assert.equal(cardOf('threads', kept).title, 'Ticket 7', 'cards already on posts stay');
});

test('the workspace switch, the budget and private addresses hold for private sites too', async () => {
  await connect();
  await connect('https://inside.example.com');
  assert.equal(await titleAfter(() => newThread(w.bob, w.pub, { content: 'https://inside.example.com/tickets/1' })), undefined);
  assert.deepEqual(calls, [], 'a name that resolves to a private address is never connected to');
  await w.admin.patch(`/workspaces/${w.ws}`, { linkPreviews: false });
  await titleAfter(() => newThread(w.bob, w.pub, { content: TICKET }));
  assert.deepEqual(calls, []);
  await w.admin.patch(`/workspaces/${w.ws}`, { linkPreviews: true });
  while (previewLimits.perWorkspace.hit('link-preview', String(w.ws)));
  await titleAfter(() => newThread(w.bob, w.pub, { content: TICKET }));
  assert.deepEqual(calls, []);
});

test('the token is sealed to its site and shows up nowhere', async () => {
  const events = capture(t as never);
  const said: unknown[] = [];
  const log = { error: console.error, warn: console.warn, log: console.log };
  for (const k of Object.keys(log) as (keyof typeof log)[]) console[k] = (...a: unknown[]) => void said.push(a.map(String));
  try {
    const add = (body: object) => w.admin.post(sites(), { name: 'Desk', origin: DESK, token: TOKEN, ...body });
    const site = await add({});
    said.push(site.json, (await add({})).json, (await add({ origin: TICKET })).json, (await add({ token: `${TOKEN} x` })).json, (await add({ token: `${TOKEN}\u00e9` })).json);
    said.push((await w.admin.get(sites())).json, (await w.admin.get(`/workspaces/${w.ws}/integrations`)).json);
    const good = await newThread(w.bob, w.pub, { content: TICKET });
    await linkPreviewsIdle();
    answer = (_url, auth) => { throw new Error(`refused ${auth}`); };
    await newThread(w.bob, w.pub, { content: `${DESK}/tickets/8` });
    await linkPreviewsIdle();
    said.push((await w.bob.get(`/threads/${good.id}`)).json);
    await w.bob.del(`/threads/${good.id}/link-preview`);
    for (const scope of ['full', { viewerId: w.ids.admin }] as const) {
      const { manifest, entries } = snapshotWorkspace(t.db, w.ws, t.config.dataDir, scope);
      const text = entries.map((e) => (typeof e.data === 'function' ? '' : Buffer.from(e.data).toString())).join('\n');
      assert.match(text, /"linkPreview":\{"url":"https:\/\/desk\.example\.com\/tickets\/7","hidden":true\}/, 'a removed preview is only its link');
      assert.ok(!text.includes('Ticket 7'));
      said.push(manifest, text);
    }
    const audit = all<{ operation_id: string; target_type: string; target_id: number }>(t.db, "SELECT * FROM audit_log WHERE operation_id LIKE '%PrivateSite%'");
    assert.deepEqual(audit.map((a) => [a.operation_id, a.target_type, a.target_id]), [['addPrivateSite', 'private_site', site.json.id]]);
    assert.equal((await w.admin.del(`${sites()}/${site.json.id}`)).status, 200);
    said.push(events.sent);
  } finally {
    Object.assign(console, log);
  }
  assert.equal(calls[0]!.auth, `Bearer ${TOKEN}`, 'the token was in use');
  assert.ok(said.length > 10);
  assert.ok(!JSON.stringify(said).includes(TOKEN));
  // Every table, with the audit log, the event log and stored API responses among them.
  await connect();
  const tables = all<{ name: string }>(t.db, "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").map((r) => r.name);
  assert.ok(tables.includes('audit_log') && tables.includes('events') && tables.includes('private_sites'));
  for (const name of tables) assert.ok(!JSON.stringify(all(t.db, `SELECT * FROM "${name}"`)).includes(TOKEN), name);
});

test('a token moved to another site or workspace can’t be opened, and it follows a new HIDOKI_SECRET_KEY', async () => {
  await connect();
  const row = one<{ token_enc: string }>(t.db, 'SELECT token_enc FROM private_sites')!;
  assert.ok(row.token_enc.startsWith('v2:'));
  assert.ok(sealStoredSecrets(t.db, { secretKey: randomBytes(32).toString('base64'), secretKeyPrevious: keys.secretKey }) >= 1);
  assert.notEqual(one<{ token_enc: string }>(t.db, 'SELECT token_enc FROM private_sites')!.token_enc, row.token_enc);
  run(t.db, "UPDATE private_sites SET token_enc = ?, origin = 'https://evil.example.org'", row.token_enc);
  assert.equal(await titleAfter(() => newThread(w.bob, w.pub, { content: 'https://evil.example.org/tickets/7' })), undefined);
  assert.deepEqual(calls, []);
});
