import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { parseMail } from '../services/mime.ts';
import { stripQuoted } from '../services/email-in.ts';

const SECRET = ['inbound', 'email', 'shared', 'value', '0123456789'].join('-');
const DOMAIN = 'in.example.com';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ inboundEmailDomain: DOMAIN, inboundEmailSecret: SECRET })));
afterEach(() => t.cleanup());

async function world() {
  const { admin, user: adminUser, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const guest = await inviteUser(t, admin, ws.id, 'gus@example.com', 'GUEST');
  const channel = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Plans' })).json.channel;
  const thread = (await admin.post(`/channels/${channel.id}/threads`, { title: 'Roadmap', content: 'First' })).json.thread;
  const dm = (await ann.client.post(`/workspaces/${ws.id}/conversations`, { userIds: [adminUser.id] })).json.conversation;
  return { admin, adminUser, ws, ann, guest, channel, thread, dm };
}

const mail = (o: { from: string; to: string; subject?: string; text?: string; extra?: string; id?: string }) =>
  [`From: ${o.from}`, `To: ${o.to}`, `Subject: ${o.subject ?? 'Hello'}`, `Message-ID: <${o.id ?? Math.random().toString(36).slice(2)}@mail.example>`,
    'MIME-Version: 1.0', ...(o.extra ? [o.extra] : ['Content-Type: text/plain; charset=utf-8']), '', o.text ?? 'Hi there'].join('\r\n');

const send = (body: string, headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }) =>
  t.app.request('/api/v1/inbound/email', { method: 'POST', headers: { 'content-type': 'message/rfc822', ...headers }, body });

const addr = async (client: { post(u: string): Promise<any> }, path: string) => (await client.post(`${path}/email-address`)).json.address as string;

test('a thread, channel and conversation each get a private address, the same one every time, and a reset swaps it', async () => {
  const w = await world();
  const a = await w.ann.client.post(`/threads/${w.thread.id}/email-address`);
  assert.equal(a.status, 200);
  assert.match(a.json.address, /^[0-9a-f]{32}@in\.example\.com$/);
  assert.equal(await addr(w.admin, `/threads/${w.thread.id}`), a.json.address, 'everyone who can see the thread gets the same address');
  const channelAddr = await addr(w.ann.client, `/channels/${w.channel.id}`);
  const convAddr = await addr(w.ann.client, `/conversations/${w.dm.id}`);
  assert.equal(new Set([a.json.address, channelAddr, convAddr]).size, 3);

  // Only an admin or whoever started it can disable it; the thread's creator here is the admin.
  assert.equal((await w.ann.client.post(`/threads/${w.thread.id}/email-address/reset`)).status, 403);
  const reset = await w.admin.post(`/threads/${w.thread.id}/email-address/reset`);
  assert.equal(reset.status, 200);
  assert.notEqual(reset.json.address, a.json.address);
  const old = await send(mail({ from: 'ann@example.com', to: a.json.address }));
  assert.equal(old.status, 404, 'the disabled address no longer reaches the thread');
  assert.equal((await send(mail({ from: 'ann@example.com', to: reset.json.address }))).status, 200);
});

test('a person who cannot see the place gets nothing, and the routes are off without the config', async () => {
  const w = await world();
  const priv = (await w.admin.post(`/workspaces/${w.ws.id}/channels`, { name: 'Hidden', public: false })).json.channel;
  assert.equal((await w.ann.client.post(`/channels/${priv.id}/email-address`)).status, 404);
  assert.equal((await w.guest.client.post(`/channels/${w.channel.id}/email-address`)).status, 404, 'a guest outside the channel');
  const off = makeTestApp();
  try {
    const o = await setupAdmin(off);
    const ch = (await o.admin.post(`/workspaces/${o.workspace.id}/channels`, { name: 'x' })).json.channel;
    assert.equal((await o.admin.post(`/channels/${ch.id}/email-address`)).status, 404);
    const res = await off.app.request('/api/v1/inbound/email', { method: 'POST', body: 'x' });
    assert.equal(res.status, 404, 'no inbound endpoint without the domain and secret');
  } finally {
    off.cleanup();
  }
});

test('mail to a thread address comments as the sender, reading the primary and a confirmed extra email', async () => {
  const w = await world();
  const to = await addr(w.ann.client, `/threads/${w.thread.id}`);
  const res = await send(mail({ from: 'Ann <ann@example.com>', to, text: 'Looks good.\r\n\r\nOn Mon, 3 Nov 2026, Ada <admin@example.com> wrote:\r\n> First\r\n-- \r\nAnn' }));
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.results[0].status, 'posted');
  const c = one<{ creator: number; content: string; thread_id: number }>(t.db, 'SELECT creator, content, thread_id FROM comments WHERE id = ?', body.results[0].id)!;
  assert.deepEqual({ creator: c.creator, content: c.content, thread_id: c.thread_id }, { creator: w.ann.user.id, content: 'Looks good.', thread_id: w.thread.id });

  run(t.db, 'INSERT INTO user_emails (user_id, email, added_at) VALUES (?, ?, 0)', w.ann.user.id, 'ann@home.example');
  const extra = await (await send(mail({ from: 'ann@home.example', to, text: 'From my other address' }))).json() as any;
  assert.equal(extra.results[0].status, 'posted');
});

test('mail from someone who is not a member, or who cannot see the place, posts nothing', async () => {
  const w = await world();
  const to = await addr(w.admin, `/channels/${w.channel.id}`);
  const before = all(t.db, 'SELECT id FROM threads').length;
  const stranger = await (await send(mail({ from: 'eve@example.com', to }))).json() as any;
  assert.deepEqual([stranger.results[0].status, stranger.results[0].reason], ['rejected', 'unknown_sender']);
  const guest = await (await send(mail({ from: 'gus@example.com', to }))).json() as any;
  assert.deepEqual([guest.results[0].status, guest.results[0].reason], ['rejected', 'not_allowed']);
  const failed = await (await send(mail({ from: 'ann@example.com', to, extra: 'Authentication-Results: mx.example; dmarc=fail\r\nContent-Type: text/plain' }))).json() as any;
  assert.equal(failed.results[0].reason, 'unauthenticated');
  assert.equal(all(t.db, 'SELECT id FROM threads').length, before);
  run(t.db, 'UPDATE channels SET archived = 1 WHERE id = ?', w.channel.id);
  const archived = await (await send(mail({ from: 'ann@example.com', to }))).json() as any;
  assert.equal(archived.results[0].reason, 'not_allowed');
});

test('mail to a channel address starts a thread titled by the subject, and to a conversation address posts a message', async () => {
  const w = await world();
  const ch = await addr(w.ann.client, `/channels/${w.channel.id}`);
  const made = await (await send(mail({ from: 'ann@example.com', to: ch, subject: 'Re: Fwd: Launch plan', text: 'Draft attached' }))).json() as any;
  const th = one<{ title: string; content: string; creator: number; channel_id: number }>(t.db, 'SELECT title, content, creator, channel_id FROM threads WHERE id = ?', made.results[0].id)!;
  assert.deepEqual({ ...th }, { title: 'Launch plan', content: 'Draft attached', creator: w.ann.user.id, channel_id: w.channel.id });
  const conv = await addr(w.admin, `/conversations/${w.dm.id}`);
  const msg = await (await send(mail({ from: 'admin@example.com', to: conv, text: 'Ping' }))).json() as any;
  assert.deepEqual({ ...one<object>(t.db, 'SELECT creator, content, conversation_id FROM conversation_messages WHERE id = ?', msg.results[0].id) },
    { creator: w.adminUser.id, content: 'Ping', conversation_id: w.dm.id });
  const outsider = await inviteUser(t, w.admin, w.ws.id, 'zed@example.com');
  const no = await (await send(mail({ from: 'zed@example.com', to: conv }))).json() as any;
  assert.equal(no.results[0].reason, 'not_allowed', 'not in that conversation');
  void outsider;
});

test('attachments are stored as files linked to the post, and a retried delivery posts once', async () => {
  const w = await world();
  const to = await addr(w.ann.client, `/threads/${w.thread.id}`);
  const png = Buffer.from('hello attachment').toString('base64');
  const raw = mail({ from: 'ann@example.com', to, id: 'same', extra: 'Content-Type: multipart/mixed; boundary="b1"',
    text: ['--b1', 'Content-Type: text/plain; charset=utf-8', '', 'See file', '--b1', 'Content-Type: text/plain; name="notes.txt"', 'Content-Disposition: attachment; filename="notes.txt"', 'Content-Transfer-Encoding: base64', '', png, '--b1--', ''].join('\r\n') });
  const first = await (await send(raw)).json() as any;
  assert.equal(first.results[0].status, 'posted');
  const c = one<{ attachments: string }>(t.db, 'SELECT attachments FROM comments WHERE id = ?', first.results[0].id)!;
  const att = JSON.parse(c.attachments);
  assert.equal(att.length, 1);
  assert.equal(att[0].fileName, 'notes.txt');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM file_refs WHERE target_type = ? AND target_id = ?', 'comment', first.results[0].id)!.n, 1);
  const again = await (await send(raw)).json() as any;
  assert.equal(again.results[0].reason, 'duplicate');
  assert.equal(all(t.db, 'SELECT id FROM comments WHERE thread_id = ?', w.thread.id).length, 1);
});

test('the endpoint needs the secret, refuses oversize mail and limits each address', async () => {
  const w = await world();
  const to = await addr(w.ann.client, `/threads/${w.thread.id}`);
  const m = mail({ from: 'ann@example.com', to });
  assert.equal((await send(m, {})).status, 401);
  assert.equal((await send(m, { authorization: 'Bearer wrong-secret-wrong-secret-12' })).status, 401);
  assert.equal((await send(m, { 'x-inbound-secret': SECRET })).status, 200);
  assert.equal((await send(m + 'x', { authorization: 'Basic ' + Buffer.from('user:' + SECRET).toString('base64') })).status, 200);
  const small = makeTestApp({ inboundEmailDomain: DOMAIN, inboundEmailSecret: SECRET, inboundEmailMaxBytes: 2000 });
  try {
    const res = await small.app.request('/api/v1/inbound/email', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: 'x'.repeat(5000) });
    assert.equal(res.status, 413);
  } finally {
    small.cleanup();
  }
  let limited = 0;
  for (let i = 0; i < 40; i++) {
    const r: any = await (await send(mail({ from: 'ann@example.com', to, text: `n${i}` }))).json();
    if (r.results[0].reason === 'rate_limited') limited++;
  }
  assert.ok(limited > 0, 'a burst to one address is cut off');
});

test('the MIME reader decodes encoded headers, quoted-printable, base64 html and nested multiparts', () => {
  const html = Buffer.from('<p>Hello <b>world</b></p><blockquote>old</blockquote>').toString('base64');
  const raw = [
    'From: =?utf-8?B?Sm9zw6k=?= <jose@example.com>', 'To: a@b.example', 'Subject: =?iso-8859-1?Q?Caf=E9_menu?=', 'Content-Type: multipart/mixed; boundary=outer', '',
    '--outer', 'Content-Type: multipart/alternative; boundary=inner', '', '--inner', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', html, '--inner--',
    '--outer', 'Content-Type: image/png', 'Content-ID: <logo>', 'Content-Transfer-Encoding: base64', '', 'AAAA',
    '--outer', 'Content-Type: application/pdf; name*=utf-8\'\'na%C3%AFve.pdf', 'Content-Transfer-Encoding: base64', '', 'AAAA', '--outer--', ''].join('\r\n');
  const m = parseMail(Buffer.from(raw));
  assert.equal(m.from, 'jose@example.com');
  assert.equal(m.fromName, 'José');
  assert.equal(m.subject, 'Café menu');
  assert.equal(m.text, 'Hello world');
  assert.deepEqual(m.attachments.map((a) => [a.fileName, a.mime]), [['naïve.pdf', 'application/pdf']], 'the signature logo is not an attachment');
  const qp = parseMail(Buffer.from('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9 and a long=\r\n line'));
  assert.equal(qp.text, 'Café and a long line');
});

test('quoted replies and signatures are cut the way Twist does, and a bare forward keeps its text', () => {
  assert.equal(stripQuoted('Thanks!\n\nOn Tue, Nov 3, 2026 at 9:00 AM Ada Admin <ada@example.com>\nwrote:\n> hi'), 'Thanks!');
  assert.equal(stripQuoted('Agreed\n\n-----Original Message-----\nFrom: A\nSent: Monday\nTo: B\nSubject: x\n\nold'), 'Agreed');
  assert.equal(stripQuoted('Agreed\n\nFrom: A <a@b.example>\nSent: Monday\nTo: B\nSubject: x\n\nold'), 'Agreed');
  assert.equal(stripQuoted('Done\n-- \nAnn Example\nCEO'), 'Done');
  assert.equal(stripQuoted('Done\n\nSent from my iPhone'), 'Done');
  assert.equal(stripQuoted('line one\n> quoted\nline two'), 'line one\nline two');
  assert.equal(stripQuoted('---------- Forwarded message ---------\nFrom: Z\n\nthe news'), '---------- Forwarded message ---------\nFrom: Z\n\nthe news');
});
