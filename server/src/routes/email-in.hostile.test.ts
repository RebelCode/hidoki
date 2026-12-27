import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { emailInLimits, receiveMail } from '../services/email-in.ts';
import { MailParseError, parseMailIsolated, PARSE_LIMITS } from '../services/mime.ts';

const SECRET = ['inbound', 'email', 'shared', 'value', '0123456789'].join('-');
const DOMAIN = 'in.example.com';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ inboundEmailDomain: DOMAIN, inboundEmailSecret: SECRET })));
afterEach(() => t.cleanup());

async function world() {
  const { admin, workspace: ws } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, ws.id, 'ann@example.com');
  const channel = (await admin.post(`/workspaces/${ws.id}/channels`, { name: 'Plans' })).json.channel;
  const thread = (await admin.post(`/channels/${channel.id}/threads`, { title: 'Roadmap', content: 'First' })).json.thread;
  const other = (await admin.post(`/channels/${channel.id}/threads`, { title: 'Other', content: 'First' })).json.thread;
  const addr = async (id: number) => (await ann.client.post(`/threads/${id}/email-address`)).json.address as string;
  return { thread, other, to: await addr(thread.id), otherTo: await addr(other.id) };
}

const mail = (o: { from: string; to: string; text?: string; type?: string }) =>
  [`From: ${o.from}`, `To: ${o.to}`, 'Subject: Hello', `Message-ID: <${Math.random().toString(36).slice(2)}@mail.example>`,
    `Content-Type: ${o.type ?? 'text/plain'}`, '', o.text ?? 'Hi there'].join('\r\n');

const send = (body: string, query = '') =>
  t.app.request('/api/v1/inbound/email' + query, { method: 'POST', headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${SECRET}` }, body });

const comments = (threadId: number) => all(t.db, 'SELECT id FROM comments WHERE thread_id = ?', threadId).length;

test('mail for no address here is turned away before its body is parsed', async () => {
  await world();
  const raw = Buffer.from(mail({ from: 'ann@example.com', to: `${'0'.repeat(32)}@${DOMAIN}`, text: '<head'.repeat(200_000), type: 'text/html' }));
  const parse = () => {
    throw new Error('parsed');
  };
  assert.equal(await receiveMail(t.deps, emailInLimits(), raw, [], parse), null);
  assert.equal(await receiveMail(t.deps, emailInLimits(), raw, ['nobody@' + DOMAIN], parse), null);
  assert.equal((await send(raw.toString())).status, 404);
});

test('the envelope recipient decides which address the mail is for', async () => {
  const w = await world();
  // The headers name one thread, the provider's envelope another: only the envelope's posts.
  const res = await send(mail({ from: 'ann@example.com', to: w.otherTo }), '?to=' + encodeURIComponent(w.to));
  assert.equal(res.status, 200);
  assert.equal(comments(w.thread.id), 1);
  assert.equal(comments(w.other.id), 0);
  const nowhere = await send(mail({ from: 'ann@example.com', to: w.to }), '?to=' + encodeURIComponent('nobody@' + DOMAIN));
  assert.equal(nowhere.status, 404);
  assert.equal(comments(w.thread.id), 1);
});

test('hostile mail to a real address is parsed off the main thread and still posts', async () => {
  const w = await world();
  const html = '<p>Hello</p>' + '<head>'.repeat(300_000);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const start = performance.now();
  const res = await send(mail({ from: 'ann@example.com', to: w.to, text: html, type: 'text/html' }));
  clearInterval(timer);
  assert.equal(res.status, 200);
  assert.ok(performance.now() - start < 2000);
  assert.equal(comments(w.thread.id), 1);
  assert.ok(ticks > 0, 'the event loop kept running');
});

test('the parse worker has a time cap, a heap cap and a concurrency cap', async () => {
  const big = Buffer.from(mail({ from: 'a@example.com', to: 'b@example.com', type: 'text/html', text: '<p>x</p>'.repeat(1024 * 1024) }));
  await assert.rejects(parseMailIsolated(big, { ...PARSE_LIMITS, timeoutMs: 1 }), (e) => e instanceof MailParseError && e.message === 'timeout');
  await assert.rejects(parseMailIsolated(big, { ...PARSE_LIMITS, maxHeapMb: 8 }), (e) => e instanceof MailParseError && /memory/.test(e.message));
  await assert.rejects(parseMailIsolated(big, { ...PARSE_LIMITS, concurrent: 0 }), (e) => e instanceof MailParseError && e.message === 'busy');
  const ok = await parseMailIsolated(Buffer.from(mail({ from: 'A@Example.com', to: 'b@example.com', text: 'fine' })));
  assert.equal(ok.from, 'a@example.com');
  assert.equal(ok.text, 'fine');
});

test("a stranger's mail doesn't use up an address's limit, and a limited delivery asks for a retry", async () => {
  const w = await world();
  for (let i = 0; i < 40; i++) {
    const r: any = await (await send(mail({ from: 'stranger@example.net', to: w.to, text: `n${i}` }))).json();
    assert.equal(r.results[0].reason, 'unknown_sender');
  }
  const res = await send(mail({ from: 'ann@example.com', to: w.to }));
  assert.equal(((await res.json()) as any).results[0].status, 'posted');
  let limited: Response | undefined;
  for (let i = 0; i < 40 && !limited; i++) {
    const r = await send(mail({ from: 'ann@example.com', to: w.to, text: `m${i}` }));
    if (r.status === 429) limited = r;
  }
  assert.ok(limited, 'a burst is cut off');
  assert.equal(((await limited.json()) as any).results[0].reason, 'rate_limited');
});
