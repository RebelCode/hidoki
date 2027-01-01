import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { operations, routes } from '../app.ts';
import { hashPassword } from '../auth/crypto.ts';
import { importRuntime } from '../routes/import.ts';
import { loadConfig } from '../config.ts';
import { tx } from '../db/db.ts';
import { codeMigrations } from '../db/migrations/code.ts';
import { RateLimiter } from '../ratelimit.ts';
import { emailInLimits, receiveMail } from '../services/email-in.ts';
import { parseMail } from '../services/mime.ts';
import { insertUser } from '../services/users.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { BODY_SCOPED, classifyRoute } from './guard.ts';
import { DAY, isReadOnly, readOnlyAt } from './policy.ts';
import { verifyStripeSignature } from './service.ts';
import { createStripeClient, encodeForm, StripeError, type StripeClient, type StripeObject } from './stripe.ts';
import type { WorkspaceRow } from '../db/rows.ts';

const SECRET = 'whsec_test_secret';
const billing = { secretKey: 'sk_test_x', webhookSecret: SECRET, priceId: 'price_seat', trialDays: 14, graceDays: 7 };

function fakeStripe() {
  const calls: { fn: string; args: any }[] = [];
  const sub: StripeObject = { id: 'sub_1', customer: 'cus_1', status: 'active', current_period_end: 2_000_000_000, items: { data: [{ id: 'si_1', quantity: 1, price: { id: 'price_seat' } }] } };
  let sessions = 0;
  const client: StripeClient & { calls: typeof calls; sub: StripeObject; failQuantity: boolean; failExpire: boolean; listed: StripeObject[]; slow: boolean } = {
    calls,
    sub,
    failQuantity: false,
    failExpire: false,
    listed: [],
    slow: false,
    async createCheckoutSession(p) {
      calls.push({ fn: 'checkout', args: p });
      if (client.slow) await new Promise((r) => setTimeout(r, 30));
      sessions++;
      return { url: 'https://checkout.example.com/s/' + sessions, id: 'cs_' + sessions, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    },
    async expireCheckoutSession(id) {
      calls.push({ fn: 'expire', args: id });
      if (client.failExpire) throw new Error('session already complete');
    },
    async listSubscriptions(p) {
      calls.push({ fn: 'list', args: p });
      return client.listed;
    },
    async createPortalSession(p) {
      calls.push({ fn: 'portal', args: p });
      return { url: 'https://portal.example.com/p/1' };
    },
    async getSubscription(id) {
      calls.push({ fn: 'getSubscription', args: id });
      return client.sub;
    },
    async setQuantity(p) {
      calls.push({ fn: 'setQuantity', args: p });
      if (client.slow) await new Promise((r) => setTimeout(r, 30));
      if (client.failQuantity) throw new Error('stripe down');
      client.sub = { ...client.sub, items: { data: [{ id: p.itemId, quantity: p.quantity, price: { id: 'price_seat' } }] } };
    },
  };
  return client;
}

let stripe: ReturnType<typeof fakeStripe>;
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => {
  stripe = fakeStripe();
  t = makeTestApp({ billing }, stripe);
});
afterEach(() => t.cleanup());

const sign = (body: string, ts = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;

let eventSeq = 0;
async function webhook(type: string, object: StripeObject, opts: { id?: string; created?: number; signature?: string } = {}) {
  const body = JSON.stringify({ id: opts.id ?? `evt_${++eventSeq}`, type, created: opts.created ?? Math.floor(Date.now() / 1000), data: { object } });
  const res = await t.app.request('/api/v1/billing/stripe-webhook', {
    method: 'POST',
    headers: { 'stripe-signature': opts.signature ?? sign(body), 'content-type': 'application/json' },
    body,
  });
  return { status: res.status, json: (await res.json()) as any };
}

const wsRow = (id: number) => t.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as unknown as WorkspaceRow;

async function readOnlyWorkspace() {
  const ctx = await setupAdmin(t);
  const member = await inviteUser(t, ctx.admin, ctx.workspace.id, 'bea@example.com');
  const thread = await ctx.admin.post(`/channels/${ctx.workspace.defaultChannelId}/threads`, { title: 'Hello', content: 'hello' });
  t.db.prepare("UPDATE workspaces SET billing_status = 'trialing', trial_ends_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 10, ctx.workspace.id);
  return { ...ctx, member, threadId: thread.json.thread.id as number };
}

const base: WorkspaceRow = {
  id: 1, name: 'x', creator: 1, created_at: 0, avatar_file_id: null, default_channel_id: null, prevent_invites: 0, prevent_guests: 0, prevent_integrations: 0,
  invite_link_token: null, billing_status: 'trialing', trial_ends_at: 1000,
  current_period_end: null, past_due_since: null, stripe_customer_id: null, stripe_subscription_id: null, stripe_item_id: null, billing_seats: 0, billing_event_at: 0, checkout_session_id: null, checkout_expires_at: null, accent: null,
};

test('signature: valid, tampered, wrong secret, missing, stale and future timestamps', () => {
  const now = 1_700_000_000;
  const body = '{"id":"evt_1"}';
  const header = (ts: number, secret = SECRET) => `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
  assert.equal(verifyStripeSignature(body, header(now), SECRET, now), true);
  assert.equal(verifyStripeSignature(body, header(now - 299), SECRET, now), true);
  assert.equal(verifyStripeSignature(body + ' ', header(now), SECRET, now), false);
  assert.equal(verifyStripeSignature(body, header(now, 'other'), SECRET, now), false);
  assert.equal(verifyStripeSignature(body, null, SECRET, now), false);
  assert.equal(verifyStripeSignature(body, 'v1=abcd', SECRET, now), false);
  assert.equal(verifyStripeSignature(body, header(now - 301), SECRET, now), false);
  assert.equal(verifyStripeSignature(body, header(now + 301), SECRET, now), false);
  assert.equal(verifyStripeSignature(body, `${header(now)},v1=00`, SECRET, now), true);
});

test('webhook rejects bad and stale signatures with 400 and changes nothing', async () => {
  const { workspace } = await setupAdmin(t);
  const sub = { ...stripe.sub, metadata: { workspace_id: String(workspace.id) } };
  const body = JSON.stringify({ id: 'evt_x', type: 'customer.subscription.created', data: { object: sub } });
  const bad = await t.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': sign(body, undefined, 'wrong') }, body });
  assert.equal(bad.status, 400);
  const stale = await t.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': sign(body, Math.floor(Date.now() / 1000) - 600) }, body });
  assert.equal(stale.status, 400);
  const none = await t.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', body });
  assert.equal(none.status, 400);
  assert.equal(wsRow(workspace.id).stripe_subscription_id, null);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM stripe_events').get()!.n, 0);
});

test('a redelivered event id is a no-op', async () => {
  const { workspace } = await setupAdmin(t);
  const sub = { ...stripe.sub, status: 'past_due', metadata: { workspace_id: String(workspace.id) } };
  assert.equal((await webhook('customer.subscription.created', sub, { id: 'evt_same' })).status, 200);
  const first = wsRow(workspace.id);
  t.db.prepare("UPDATE workspaces SET billing_status = 'active', past_due_since = NULL WHERE id = ?").run(workspace.id);
  const again = await webhook('customer.subscription.created', sub, { id: 'evt_same' });
  assert.equal(again.status, 200);
  assert.equal(wsRow(workspace.id).billing_status, 'active', 'second delivery did not re-apply');
  assert.equal(first.billing_status, 'past_due');
});

test('status transitions through checkout, payment failure, recovery and cancellation', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const meta = { workspace_id: String(workspace.id) };
  const status = async () => (await admin.get(`/workspaces/${workspace.id}/billing`)).json;
  assert.equal((await status()).status, 'trialing');
  assert.equal((await status()).hasSubscription, false);

  const done = await webhook('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: String(workspace.id), metadata: meta });
  assert.equal(done.status, 200);
  let s = await status();
  assert.deepEqual([s.status, s.hasSubscription, s.readOnly, s.seats, s.currentPeriodEnd], ['active', true, false, 1, 2_000_000_000]);
  assert.equal(wsRow(workspace.id).stripe_customer_id, 'cus_1');

  stripe.sub = { ...stripe.sub, status: 'past_due' };
  await webhook('invoice.payment_failed', { subscription: 'sub_1', customer: 'cus_1' });
  s = await status();
  assert.equal(s.status, 'past_due');
  assert.equal(s.readOnly, false, 'inside the grace period');
  const since = wsRow(workspace.id).past_due_since;
  assert.ok(since);

  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'past_due' });
  assert.equal(wsRow(workspace.id).past_due_since, since, 'a repeated past_due keeps the original timestamp');

  stripe.sub = { ...stripe.sub, status: 'active' };
  await webhook('invoice.paid', { subscription: 'sub_1', customer: 'cus_1' });
  s = await status();
  assert.equal(s.status, 'active');
  assert.equal(wsRow(workspace.id).past_due_since, null);

  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'unpaid' }, { created: Math.floor(Date.now() / 1000) + 10 });
  s = await status();
  assert.deepEqual([s.status, s.readOnly], ['unpaid', true]);

  await webhook('customer.subscription.deleted', { ...stripe.sub, status: 'canceled' }, { created: Math.floor(Date.now() / 1000) + 20 });
  s = await status();
  assert.deepEqual([s.status, s.readOnly], ['canceled', true]);
});

test('an older subscription event does not overwrite a newer one', async () => {
  const { workspace } = await setupAdmin(t);
  const meta = { workspace_id: String(workspace.id) };
  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'active', metadata: meta }, { created: 2000 });
  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'past_due', metadata: meta }, { created: 1000 });
  assert.equal(wsRow(workspace.id).billing_status, 'active');
});

test('readOnly rules including the trial and grace boundaries', () => {
  const at = 1_000_000;
  assert.equal(isReadOnly({ ...base, trial_ends_at: at + 1 }, 7, at), false);
  assert.equal(isReadOnly({ ...base, trial_ends_at: at }, 7, at), true);
  assert.equal(isReadOnly({ ...base, trial_ends_at: at - 1, stripe_subscription_id: 'sub_1' }, 7, at), false);
  assert.equal(isReadOnly({ ...base, trial_ends_at: null }, 7, at), false);
  assert.equal(isReadOnly({ ...base, billing_status: 'active' }, 7, at), false);
  assert.equal(isReadOnly({ ...base, billing_status: 'canceled' }, 7, at), true);
  assert.equal(isReadOnly({ ...base, billing_status: 'unpaid' }, 7, at), true);
  assert.equal(isReadOnly({ ...base, billing_status: 'incomplete', trial_ends_at: at + 1 }, 7, at), false);
  assert.equal(isReadOnly({ ...base, billing_status: 'incomplete', trial_ends_at: at }, 7, at), true, 'incomplete after the trial is read-only');
  assert.equal(isReadOnly({ ...base, billing_status: null }, 7, at), false);
  const pastDue = (since: number) => ({ ...base, billing_status: 'past_due', past_due_since: since });
  assert.equal(isReadOnly(pastDue(at - 7 * DAY), 7, at), false, 'exactly at the end of grace is still writable');
  assert.equal(isReadOnly(pastDue(at - 7 * DAY - 1), 7, at), true, 'one second past grace is read-only');
  assert.equal(isReadOnly(pastDue(at - 7 * DAY - 1), 14, at), false);
});

test('new workspaces start a trial and the billing endpoint reports it', async () => {
  const { admin, workspace } = await setupAdmin(t);
  assert.equal(workspace.readOnly, false);
  const res = await admin.get(`/workspaces/${workspace.id}/billing`);
  assert.equal(res.status, 200);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Math.abs(res.json.trialEndsAt - (now + 14 * DAY)) < 5);
  assert.equal(res.json.readOnlyAt, res.json.trialEndsAt);
  assert.deepEqual({ ...res.json, trialEndsAt: 0, readOnlyAt: 0 }, {
    enabled: true, status: 'trialing', trialEndsAt: 0, readOnlyAt: 0, currentPeriodEnd: null, seats: 0, billableMembers: 1, readOnly: false, hasSubscription: false,
  });
});

test('billing endpoints are admin only', async () => {
  const { admin, workspace, member } = await readOnlyWorkspace();
  assert.equal((await member.client.get(`/workspaces/${workspace.id}/billing`)).status, 403);
  assert.equal((await member.client.post(`/workspaces/${workspace.id}/billing/checkout`)).status, 403);
  assert.equal((await admin.get(`/workspaces/${workspace.id}/billing`)).status, 200);
});

test('a read-only workspace gets no suggested follow-ups, as it gets no summaries', async () => {
  const { admin, threadId } = await readOnlyWorkspace();
  const res = await admin.post('/follow-up-suggestions', { threadId });
  assert.equal(res.status, 402, JSON.stringify(res.json));
});

test('checkout bills one seat per billable member and portal needs a customer', async () => {
  const { admin, workspace } = await readOnlyWorkspace();
  const co = await admin.post(`/workspaces/${workspace.id}/billing/checkout`);
  assert.equal(co.status, 200);
  assert.equal(co.json.url, 'https://checkout.example.com/s/1');
  const call = stripe.calls.find((c) => c.fn === 'checkout')!.args;
  assert.deepEqual([call.quantity, call.workspaceId, call.customerId, call.email, call.priceId], [2, workspace.id, null, 'admin@example.com', 'price_seat']);
  assert.equal(call.successUrl, `http://localhost:8080/settings/billing?checkout=success&workspace=${workspace.id}`);
  assert.equal((await admin.post(`/workspaces/${workspace.id}/billing/portal`)).status, 409);

  await webhook('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: String(workspace.id) });
  const portal = await admin.post(`/workspaces/${workspace.id}/billing/portal`);
  assert.equal(portal.json.url, 'https://portal.example.com/p/1');
  assert.equal((await admin.post(`/workspaces/${workspace.id}/billing/checkout`)).status, 409);
});

test('read-only workspace: writes return 402, reads, export and billing keep working', async () => {
  const { admin, workspace, member, threadId } = await readOnlyWorkspace();
  const channelId = workspace.defaultChannelId;
  const ws = await member.client.get(`/workspaces/${workspace.id}`);
  assert.equal(ws.json.workspace.readOnly, true);
  assert.equal((await admin.get('/auth/me')).json.workspaces[0].readOnly, true);

  const blocked: [string, string, unknown][] = [
    ['POST', `/channels/${channelId}/threads`, { title: 't', content: 'hello' }],
    ['POST', `/workspaces/${workspace.id}/invites`, { email: 'c@example.com' }],
    ['POST', `/workspaces/${workspace.id}/channels`, { name: 'new' }],
    ['POST', `/workspaces/${workspace.id}/groups`, { name: 'Design' }],
    ['POST', `/workspaces/${workspace.id}/conversations`, { userIds: [member.user.id], content: 'hi' }],
    ['PATCH', `/workspaces/${workspace.id}`, { name: 'Renamed' }],
    ['POST', `/workspaces/${workspace.id}/import/twist`, { token: 'x' }],
    ['POST', '/reactions', { targetType: 'thread', targetId: threadId, emoji: ':+1:' }],
  ];
  for (const [method, url, body] of blocked) {
    const res = await admin.req(method, url, body);
    assert.equal(res.status, 402, `${method} ${url}`);
    assert.equal(res.json.error.code, 'payment_required');
  }
  const form = new FormData();
  form.append('workspaceId', String(workspace.id));
  form.append('file', new Blob(['hi'], { type: 'text/plain' }), 'a.txt');
  assert.equal((await admin.req('POST', '/files', form)).status, 402);

  assert.equal((await admin.get(`/channels/${channelId}/threads`)).status, 200);
  assert.equal((await admin.get(`/workspaces/${workspace.id}/search?q=hello`)).status, 200);
  assert.equal((await admin.get(`/workspaces/${workspace.id}/export`)).status, 200);
  assert.equal((await admin.get(`/workspaces/${workspace.id}/billing`)).status, 200);
  assert.equal((await admin.patch('/me', { name: 'Ada B' })).status, 200);
  assert.equal((await admin.post('/auth/logout')).status, 200);
});

test('a thread written while writable is readable once the workspace goes read-only, and writes resume after payment', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const posted = await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'Hello', content: 'first' });
  assert.equal(posted.status, 201);
  const threadId = posted.json.thread.id;
  t.db.prepare("UPDATE workspaces SET billing_status = 'unpaid' WHERE id = ?").run(workspace.id);
  assert.equal((await admin.post(`/threads/${threadId}/comments`, { content: 'late' })).status, 402);
  assert.equal((await admin.get(`/threads/${threadId}`)).status, 200);
  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'active', metadata: { workspace_id: String(workspace.id) } });
  assert.equal((await admin.post(`/threads/${threadId}/comments`, { content: 'back' })).status, 201);
});

test('past_due is writable inside the grace period and read-only after it', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const post = () => admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' });
  const now = Math.floor(Date.now() / 1000);
  t.db.prepare("UPDATE workspaces SET billing_status = 'past_due', stripe_subscription_id = 'sub_1', past_due_since = ? WHERE id = ?").run(now - 6 * DAY, workspace.id);
  assert.equal((await post()).status, 201);
  t.db.prepare('UPDATE workspaces SET past_due_since = ? WHERE id = ?').run(now - 8 * DAY, workspace.id);
  assert.equal((await post()).status, 402);
});

test('with billing off nothing changes: no billing routes, never read-only', async () => {
  const off = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(off);
    assert.equal('readOnly' in workspace, false);
    assert.equal((await admin.get(`/workspaces/${workspace.id}/billing`)).status, 404);
    assert.equal((await admin.post(`/workspaces/${workspace.id}/billing/checkout`)).status, 404);
    const hook = await off.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', body: '{}' });
    assert.equal(hook.status, 403, 'the webhook path is not exempt from the CSRF check, as on a server without billing');
    const csrf = { 'x-requested-with': 'hidoki' };
    assert.equal((await off.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', body: '{}', headers: csrf })).status, 404);
    off.db.prepare("UPDATE workspaces SET billing_status = 'canceled' WHERE id = ?").run(workspace.id);
    assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 201);
    assert.equal('readOnly' in (await admin.get(`/workspaces/${workspace.id}`)).json.workspace, false);
    assert.equal('readOnly' in (await admin.get('/auth/me')).json.workspaces[0], false);
    assert.equal(off.deps.billing, null);
  } finally {
    off.cleanup();
  }
});

test('billable members exclude pending, bot, guest and removed users', async () => {
  const { admin, workspace } = await setupAdmin(t);
  await inviteUser(t, admin, workspace.id, 'user@example.com');
  const guest = await inviteUser(t, admin, workspace.id, 'guest@example.com', 'GUEST');
  const gone = await inviteUser(t, admin, workspace.id, 'gone@example.com');
  const ins = t.db.prepare("INSERT INTO users (id, email, name, short_name, pending, bot, created_at) VALUES (?, ?, ?, ?, ?, ?, 0)");
  ins.run(900, 'pending@example.com', 'Pending', 'Pending', 1, 0);
  ins.run(901, 'bot@example.com', 'Bot', 'Bot', 0, 1);
  for (const id of [900, 901]) t.db.prepare("INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)").run(workspace.id, id);
  assert.equal(t.deps.billing!.billableMembers(workspace.id), 3, 'admin, user and gone count; guest, pending and bot do not');
  assert.equal((await admin.del(`/workspaces/${workspace.id}/users/${gone.user.id}`)).status, 200);
  assert.equal(t.deps.billing!.billableMembers(workspace.id), 2);
  assert.equal((await admin.get(`/workspaces/${workspace.id}/billing`)).json.billableMembers, 2);
  assert.ok(guest.user.id);
});

async function subscribed() {
  const ctx = await setupAdmin(t);
  await webhook('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', client_reference_id: String(ctx.workspace.id) });
  stripe.calls.length = 0;
  return ctx;
}
const quantities = () => stripe.calls.filter((c) => c.fn === 'setQuantity').map((c) => c.args.quantity);

test('seat sync follows membership changes after the request commits', async () => {
  const { admin, workspace } = await subscribed();
  const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com');
  await t.deps.billing!.settled();
  assert.deepEqual(quantities(), [2]);
  assert.equal(wsRow(workspace.id).billing_seats, 2);

  await inviteUser(t, admin, workspace.id, 'guest@example.com', 'GUEST');
  await t.deps.billing!.settled();
  assert.deepEqual(quantities(), [2], 'a guest does not change the count');

  await admin.patch(`/workspaces/${workspace.id}/users/${bea.user.id}`, { role: 'GUEST' });
  await t.deps.billing!.settled();
  assert.deepEqual(quantities(), [2, 1]);

  await admin.patch(`/workspaces/${workspace.id}/users/${bea.user.id}`, { role: 'USER' });
  await t.deps.billing!.settled();
  await admin.del(`/workspaces/${workspace.id}/users/${bea.user.id}`);
  await t.deps.billing!.settled();
  assert.deepEqual(quantities(), [2, 1, 2, 1]);
  for (const call of stripe.calls.filter((c) => c.fn === 'setQuantity')) assert.deepEqual([call.args.subscriptionId, call.args.itemId], ['sub_1', 'si_1']);
});

test('a failed seat sync leaves the request intact and reconcile fixes the drift', async () => {
  const { admin, workspace } = await subscribed();
  stripe.failQuantity = true;
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com');
    await t.deps.billing!.settled();
    assert.ok(bea.user.id, 'the invite itself succeeded');
    assert.equal(errors.length, 1);
  } finally {
    console.error = original;
  }
  assert.equal(wsRow(workspace.id).billing_seats, 1, 'not recorded as synced');

  stripe.failQuantity = false;
  const result = await t.deps.billing!.reconcile();
  assert.deepEqual(result, { checked: 1, fixed: 1, failed: 0 });
  assert.deepEqual(quantities().at(-1), 2);
  assert.equal(wsRow(workspace.id).billing_seats, 2);
  assert.deepEqual(await t.deps.billing!.reconcile(), { checked: 1, fixed: 0, failed: 0 });
});

test('reconcile also pulls status from Stripe', async () => {
  const { workspace } = await subscribed();
  stripe.sub = { ...stripe.sub, status: 'canceled' };
  await t.deps.billing!.reconcile();
  assert.equal(wsRow(workspace.id).billing_status, 'canceled');
});

test('every mutating route is either scoped to a workspace, body-scoped or deliberately exempt', async () => {
  const withBilling = makeTestApp({ billing, twistCompat: true }, stripe);
  try {
    const mutating = withBilling.app.routes.filter((r) => r.path.startsWith('/api/v1/') && !['GET', 'HEAD', 'OPTIONS'].includes(r.method) && r.path !== '/api/v1/*'
      && !(r.method === 'ALL' && r.path.endsWith('/*') && r.path === '/api/v1/*'));
    assert.ok(mutating.length > 60, `expected the full route table, got ${mutating.length}`);
    assert.ok(operations.length + routes.length > 15);
    const unclassified = mutating.filter((r) => classifyRoute(r.method, r.path.replace('/api/v1', '')) === null).map((r) => `${r.method} ${r.path}`);
    assert.deepEqual(unclassified, [], 'new mutating routes must be added to the billing guard scopes or its exempt list');
    const kinds = new Set(mutating.map((r) => classifyRoute(r.method, r.path.replace('/api/v1', ''))));
    assert.deepEqual([...kinds].sort(), ['allowed', 'body', 'exempt', 'scoped']);
    assert.deepEqual(BODY_SCOPED.map((p) => classifyRoute('POST', p)), ['body', 'body', 'body', 'body', 'body', 'body']);
  } finally {
    withBilling.cleanup();
  }
});

test('routes added since billing was written are classified by what they do', () => {
  for (const [method, path] of [['POST', '/conversations/:id/unread'], ['POST', '/channels/:id/mark-all-read'], ['PATCH', '/workspaces/:ws/notification-settings'],
    ['POST', '/inbound/email'], ['POST', '/oauth/authorization'], ['POST', '/hooks/github/:token']] as const) assert.equal(classifyRoute(method, path), 'exempt', `${method} ${path}`);
  for (const [method, path] of [['POST', '/workspaces/:ws/delete'], ['POST', '/workspaces/:ws/exports'], ['DELETE', '/webhook-endpoints/:id'],
    ['DELETE', '/agents/:id/credentials/:credentialId'], ['POST', '/runs/:id/cancel'], ['POST', '/jobs/:id/cancel']] as const) assert.equal(classifyRoute(method, path), 'allowed', `${method} ${path}`);
  for (const [method, path] of [['POST', '/join/:token/accept'], ['POST', '/join/:token/request'], ['POST', '/webhook-endpoints/:id/test'],
    ['POST', '/runs/:id/finish'], ['POST', '/approvals/:id/decision'], ['POST', '/shortcuts/:id/run']] as const) assert.equal(classifyRoute(method, path), 'scoped', `${method} ${path}`);
});

test('the team link cannot add a member to a read-only workspace', async () => {
  const { workspace } = await readOnlyWorkspace();
  t.db.prepare('UPDATE workspaces SET invite_link_token = ? WHERE id = ?').run('team-link-token-for-billing-test', workspace.id);
  const passwordHash = await hashPassword('correct horse');
  const outsiderId = tx(t.db, () => insertUser(t.db, { email: 'out@example.com', name: 'Out Sider', passwordHash }));
  const outsider = t.client();
  assert.equal((await outsider.post('/auth/login', { email: 'out@example.com', password: 'correct horse' })).status, 200);
  const res = await outsider.post('/join/team-link-token-for-billing-test/accept', {});
  assert.equal(res.status, 402);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM workspace_users WHERE workspace_id = ? AND user_id = ?').get(workspace.id, outsiderId)!.n, 0);
  t.db.prepare("UPDATE workspaces SET billing_status = 'active', trial_ends_at = NULL WHERE id = ?").run(workspace.id);
  assert.equal((await outsider.post('/join/team-link-token-for-billing-test/accept', {})).status, 200);
});

test('classifyRoute rejects an unknown mutating path', () => {
  assert.equal(classifyRoute('POST', '/widgets/:id/rename'), null);
  assert.equal(classifyRoute('POST', '/threads/:id/rename'), 'scoped');
});

test('stripe client sends form-encoded bearer requests to the Stripe API', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const client = createStripeClient('sk_test_abc', async (url, init) => {
    seen.push({ url: String(url), init: init! });
    return new Response(JSON.stringify({ url: 'https://checkout.example.com/x', id: 'cs_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  await client.createCheckoutSession({ priceId: 'price_1', quantity: 3, workspaceId: 9, customerId: null, email: 'a@example.com', successUrl: 'https://app.example.com/ok', cancelUrl: 'https://app.example.com/no' });
  const first = seen[0]!;
  assert.equal(first.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal((first.init.headers as Record<string, string>).authorization, 'Bearer sk_test_abc');
  const form = new URLSearchParams(first.init.body as string);
  assert.equal(form.get('mode'), 'subscription');
  assert.equal(form.get('line_items[0][price]'), 'price_1');
  assert.equal(form.get('line_items[0][quantity]'), '3');
  assert.equal(form.get('subscription_data[metadata][workspace_id]'), '9');
  assert.equal(form.get('customer_email'), 'a@example.com');
  assert.equal(encodeForm({ a: { b: 1 }, c: undefined }), 'a%5Bb%5D=1');
  const failing = createStripeClient('sk_test_abc', async () => new Response(JSON.stringify({ error: { message: 'No such price' } }), { status: 400 }));
  await assert.rejects(failing.getSubscription('sub_1'), /No such price/);
});

test('config: billing is off unless HIDOKI_BILLING=stripe and then needs its keys', () => {
  assert.equal(loadConfig({}).billing, null);
  assert.equal(loadConfig({ HIDOKI_BILLING: 'no', STRIPE_SECRET_KEY: 'sk' }).billing, null);
  assert.equal(loadConfig({ STRIPE_SECRET_KEY: 'a', STRIPE_WEBHOOK_SECRET: 'b', STRIPE_PRICE_ID: 'c' }).billing, null);
  assert.throws(() => loadConfig({ HIDOKI_BILLING: 'stripe' }), /STRIPE_SECRET_KEY/);
  const cfg = loadConfig({ HIDOKI_BILLING: 'stripe', STRIPE_SECRET_KEY: 'a', STRIPE_WEBHOOK_SECRET: 'b', STRIPE_PRICE_ID: 'c', HIDOKI_TRIAL_DAYS: '30' }).billing!;
  assert.deepEqual([cfg.trialDays, cfg.graceDays], [30, 7]);
  assert.throws(() => loadConfig({ HIDOKI_BILLING: 'stripe', STRIPE_SECRET_KEY: 'a', STRIPE_WEBHOOK_SECRET: 'b', STRIPE_PRICE_ID: 'c', HIDOKI_TRIAL_DAYS: 'x' }), /HIDOKI_TRIAL_DAYS/);
  // The pre-rename names still work, as they do for every other setting.
  assert.equal(loadConfig({ FILO_BILLING: 'stripe', STRIPE_SECRET_KEY: 'a', STRIPE_WEBHOOK_SECRET: 'b', STRIPE_PRICE_ID: 'c', FILO_TRIAL_DAYS: '3' }).billing!.trialDays, 3);
});
const now = () => Math.floor(Date.now() / 1000);

test('encoded paths cannot slip past the guard', async () => {
  const { admin, workspace, threadId } = await readOnlyWorkspace();
  assert.equal((await admin.post(`/threads/${threadId}/comments`, { content: 'x' })).status, 402);
  assert.equal((await admin.post(`/%74hreads/${threadId}/comments`, { content: 'bypass' })).status, 402);
  assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/%74hreads`, { title: 'x', content: 'y' })).status, 402);
  assert.equal((await admin.post(`/threads/${threadId}/comments/`, { content: 'slash' })).status, 402);
  assert.equal((await admin.post(`/api/v1/%74hreads/${threadId}/comments`, { content: 'full' })).status, 402);
});

test('a mutating route the guard does not know is rejected, not passed through', async () => {
  routes.push((api) => void api.post('/zz-unclassified', (c) => c.json({ reached: true })));
  const off = makeTestApp();
  const on = makeTestApp({ billing }, stripe);
  try {
    const a = await setupAdmin(off);
    assert.equal((await a.admin.post('/zz-unclassified')).status, 200, 'control: the route works when billing is off');
    const b = await setupAdmin(on);
    const res = await b.admin.post('/zz-unclassified');
    assert.notEqual(res.status, 200);
    assert.equal(res.json?.reached, undefined);
  } finally {
    routes.pop();
    off.cleanup();
    on.cleanup();
  }
});

test('actions that reduce access or cost stay available while read-only', async () => {
  const { admin, workspace, member } = await readOnlyWorkspace();
  const hook = t.db.prepare(`INSERT INTO incoming_webhooks (id, workspace_id, channel_id, name, token_hash, created_by, created_at) VALUES (1, ?, ?, 'h', 'hash', 1, 0)`);
  hook.run(workspace.id, workspace.defaultChannelId);
  assert.equal((await admin.del(`/workspaces/${workspace.id}/webhooks/incoming/1`)).status, 200);
  assert.equal((await member.client.post(`/channels/${workspace.defaultChannelId}/leave`)).status, 200);
  assert.equal((await member.client.post(`/channels/${workspace.defaultChannelId}/join`)).status, 200);
  assert.equal((await admin.patch(`/workspaces/${workspace.id}/users/${member.user.id}`, { role: 'GUEST' })).status, 200);
  assert.equal((await admin.post(`/workspaces/${workspace.id}/sync/twist/disable`)).status, 200);
  assert.equal((await admin.del(`/workspaces/${workspace.id}/sync/twist/me`)).status, 200);
  assert.equal((await admin.del(`/workspaces/${workspace.id}/users/${member.user.id}`)).status, 200);
  assert.equal((await admin.post(`/workspaces/${workspace.id}/groups`, { name: 'No' })).status, 402);
});

test('while read-only, role changes that reduce access pass and promotions return 402', async () => {
  const { admin, workspace, member } = await readOnlyWorkspace();
  const url = `/workspaces/${workspace.id}/users/${member.user.id}`;
  const role = () => (t.db.prepare('SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?').get(workspace.id, member.user.id) as { role: string }).role;
  const promote = await admin.patch(url, { role: 'ADMIN' });
  assert.equal(promote.status, 402);
  assert.equal(promote.json.error.code, 'payment_required');
  assert.equal(role(), 'USER', 'the promotion was not applied');
  assert.equal((await admin.patch(url, { role: 'USER' })).status, 402, 'a no-op is not a reduction');
  assert.equal((await admin.patch(url, { role: 'GUEST' })).status, 200);
  assert.equal(role(), 'GUEST');
  assert.equal((await admin.patch(url, { role: 'USER' })).status, 402, 'guest to user adds a seat');
  assert.equal(role(), 'GUEST');
});

test('removing a member while read-only still syncs seats', async () => {
  const { admin, workspace } = await subscribed();
  const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com');
  await t.deps.billing!.settled();
  t.db.prepare("UPDATE workspaces SET billing_status = 'unpaid' WHERE id = ?").run(workspace.id);
  t.db.prepare("UPDATE workspaces SET billing_status = 'past_due', past_due_since = ? WHERE id = ?").run(now() - 30 * DAY, workspace.id);
  assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 402);
  stripe.calls.length = 0;
  assert.equal((await admin.del(`/workspaces/${workspace.id}/users/${bea.user.id}`)).status, 200);
  await t.deps.billing!.settled();
  assert.deepEqual(quantities(), [1]);
});

test('Twist DM import checks the workspace the handler resolves', async () => {
  const real = { ...importRuntime };
  try {
    const { admin, workspace } = await setupAdmin(t);
    const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com');
    t.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword('bea secret pass'), bea.user.id);
    t.db.prepare("INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id) VALUES ('twist', ?, 'workspace', '900', ?)").run(workspace.id, workspace.id);
    t.db.prepare("INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id) VALUES ('twist', ?, 'user', '501', ?)").run(workspace.id, bea.user.id);
    importRuntime.twistIdentity = (async () => ({ workspaceId: 900, userId: 501, email: '' })) as typeof importRuntime.twistIdentity;
    importRuntime.exportConversations = (async () => ({ complete: true })) as typeof importRuntime.exportConversations;
    t.db.prepare("UPDATE workspaces SET billing_status = 'canceled' WHERE id = ?").run(workspace.id);
    const res = await bea.client.post('/me/import/twist-conversations', { token: 'tok' });
    assert.equal(res.status, 402);
    t.db.prepare("UPDATE workspaces SET billing_status = 'active' WHERE id = ?").run(workspace.id);
    const started = await bea.client.post('/me/import/twist-conversations', { token: 'tok' });
    assert.equal(started.status, 202, 'control: allowed when writable');
    // The stubbed export stays in place until the job has finished, so the job never reaches the real Twist.
    const finished = ['done', 'failed', 'incomplete'];
    let status = '';
    for (const deadline = Date.now() + 15_000; Date.now() < deadline && !finished.includes(status); await new Promise((r) => setTimeout(r, 10))) {
      status = (await bea.client.get('/import-jobs/' + started.json.job.id)).json.job?.status;
    }
    assert.ok(finished.includes(status), `the import job is still ${status}`);
  } finally {
    Object.assign(importRuntime, real);
  }
});

test('one trial per person: a second workspace by the same creator starts read-only but can check out', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const first = await admin.get(`/workspaces/${workspace.id}/billing`);
  assert.equal(first.json.readOnly, false);
  const second = (await admin.post('/workspaces', { name: 'Second' })).json.workspace;
  assert.equal(second.readOnly, true);
  assert.equal((await admin.post(`/channels/${second.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 402);
  const co = await admin.post(`/workspaces/${second.id}/billing/checkout`);
  assert.equal(co.status, 200);
  assert.equal((await admin.get(`/workspaces/${second.id}/billing`)).json.readOnly, true);
  assert.equal((await admin.get(`/channels/${second.defaultChannelId}/threads`)).status, 200);
  const anon = t.client();
  const signup = await anon.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  assert.equal(signup.status, 200);
});

test('a user who was once an admin of a workspace does not get a fresh trial either', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com', 'ADMIN');
  const mine = (await bea.client.post('/workspaces', { name: 'Beas' })).json.workspace;
  assert.equal(mine.readOnly, true);
});

test('incomplete subscriptions are read-only once the trial has passed', async () => {
  const { admin, workspace } = await setupAdmin(t);
  t.db.prepare("UPDATE workspaces SET billing_status = 'incomplete', stripe_subscription_id = 'sub_1', trial_ends_at = ? WHERE id = ?").run(now() + 100, workspace.id);
  const post = () => admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' });
  assert.equal((await post()).status, 201);
  t.db.prepare('UPDATE workspaces SET trial_ends_at = ? WHERE id = ?').run(now() - 1, workspace.id);
  assert.equal((await post()).status, 402);
});

test('readOnlyAt reports when the workspace will turn read-only', async () => {
  const at = 1_000_000;
  assert.equal(readOnlyAt({ ...base, trial_ends_at: at + 50 }, 7, at), at + 50);
  assert.equal(readOnlyAt({ ...base, trial_ends_at: at + 50, stripe_subscription_id: 's' }, 7, at), null);
  assert.equal(readOnlyAt({ ...base, trial_ends_at: at - 1 }, 7, at), null, 'already read-only');
  assert.equal(readOnlyAt({ ...base, billing_status: 'past_due', past_due_since: at - DAY }, 7, at), at - DAY + 7 * DAY);
  assert.equal(readOnlyAt({ ...base, billing_status: 'past_due', past_due_since: at - 8 * DAY }, 7, at), null);
  assert.equal(readOnlyAt({ ...base, billing_status: 'active' }, 7, at), null);
  const { admin, workspace } = await setupAdmin(t);
  const since = now() - DAY;
  t.db.prepare("UPDATE workspaces SET billing_status = 'past_due', stripe_subscription_id = 'sub_1', past_due_since = ? WHERE id = ?").run(since, workspace.id);
  const res = await admin.get(`/workspaces/${workspace.id}/billing`);
  assert.equal(res.json.readOnlyAt, since + 7 * DAY);
});

test('events: older is skipped, a tie or an invoice event reads the real state from Stripe', async () => {
  const { admin, workspace } = await subscribed();
  const meta = { workspace_id: String(workspace.id) };
  const status = async () => (await admin.get(`/workspaces/${workspace.id}/billing`)).json.status;
  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'active', metadata: meta }, { created: 5000 });
  stripe.sub = { ...stripe.sub, status: 'active' };
  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'past_due', metadata: meta }, { created: 5000 });
  assert.equal(await status(), 'active', 'a tie takes Stripe\'s actual status, not the event payload');
  await webhook('customer.subscription.updated', { ...stripe.sub, status: 'past_due', metadata: meta }, { created: 4999 });
  assert.equal(await status(), 'active', 'older is ignored');
  stripe.sub = { ...stripe.sub, status: 'active' };
  await webhook('invoice.payment_failed', { subscription: 'sub_1', customer: 'cus_1' });
  assert.equal(await status(), 'active', 'a failed-invoice event does not force past_due when Stripe says active');
});

test('oversized webhook bodies are refused before any verification', async () => {
  const res = await t.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', headers: { 'content-length': String(600 * 1024) }, body: 'x'.repeat(600 * 1024) });
  assert.equal(res.status, 413);
  const ok = await t.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', body: 'x'.repeat(1000) });
  assert.equal(ok.status, 400);
});

test('a stray subscription cannot take over a workspace with a live one', async () => {
  const { admin, workspace } = await subscribed();
  const before = wsRow(workspace.id);
  const stray = { id: 'sub_stray', customer: 'cus_1', status: 'canceled', items: { data: [{ id: 'si_x', quantity: 9, price: { id: 'price_seat' } }] } };
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    assert.equal((await webhook('customer.subscription.deleted', stray)).status, 200);
    assert.equal((await webhook('customer.subscription.updated', { ...stray, status: 'active' })).status, 200);
  } finally {
    console.error = original;
  }
  const after = wsRow(workspace.id);
  assert.deepEqual([after.stripe_subscription_id, after.stripe_item_id, after.billing_status, after.billing_seats], [before.stripe_subscription_id, before.stripe_item_id, 'active', before.billing_seats]);
  assert.ok(errors.length >= 2, 'ignored events are logged');
  assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'a', content: 'b' })).status, 201);
});

test('a subscription for another price is never adopted', async () => {
  const { workspace } = await setupAdmin(t);
  const other = { id: 'sub_other', customer: 'cus_9', status: 'active', metadata: { workspace_id: String(workspace.id) }, items: { data: [{ id: 'si_o', quantity: 1, price: { id: 'price_other' } }] } };
  const original = console.error;
  console.error = () => {};
  try {
    await webhook('customer.subscription.created', other);
    stripe.sub = other;
    await webhook('checkout.session.completed', { mode: 'subscription', subscription: 'sub_other', customer: 'cus_9', client_reference_id: String(workspace.id) });
  } finally {
    console.error = original;
  }
  assert.equal(wsRow(workspace.id).stripe_subscription_id, null);
  assert.equal(wsRow(workspace.id).billing_status, 'trialing');
});

test('checkout: a second request expires the open session, concurrent requests are refused, a failed expiry is refused', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const url = `/workspaces/${workspace.id}/billing/checkout`;
  const first = await admin.post(url);
  assert.equal(first.json.url, 'https://checkout.example.com/s/1');
  assert.equal(wsRow(workspace.id).checkout_session_id, 'cs_1');
  const second = await admin.post(url);
  assert.equal(second.status, 200);
  assert.deepEqual(stripe.calls.filter((c) => c.fn === 'expire').map((c) => c.args), ['cs_1']);
  assert.equal(wsRow(workspace.id).checkout_session_id, 'cs_2');

  stripe.failExpire = true;
  const refused = await admin.post(url);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.code, 'checkout_open');
  assert.equal(stripe.calls.filter((c) => c.fn === 'checkout').length, 2, 'no third session was created');

  stripe.failExpire = false;
  t.db.prepare('UPDATE workspaces SET checkout_session_id = NULL, checkout_expires_at = NULL WHERE id = ?').run(workspace.id);
  // The first request waits on Stripe until the second has been refused, however slow the machine is.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const create = stripe.createCheckoutSession;
  stripe.createCheckoutSession = async (p) => {
    await gate;
    return create(p);
  };
  const a = admin.post(url);
  const b = admin.post(url);
  const refusedFirst = await Promise.race([a, b]);
  assert.equal(refusedFirst.status, 409);
  release();
  assert.deepEqual([(await a).status, (await b).status].sort(), [200, 409]);
});

test('reconcile repairs a workspace whose stored subscription is canceled while Stripe has a live one', async () => {
  const { admin, workspace } = await setupAdmin(t);
  t.db.prepare("UPDATE workspaces SET billing_status = 'canceled', stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_old', stripe_item_id = 'si_old' WHERE id = ?").run(workspace.id);
  assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 402);
  stripe.listed = [{ id: 'sub_new', customer: 'cus_1', status: 'active', items: { data: [{ id: 'si_new', quantity: 1, price: { id: 'price_seat' } }] } }];
  const result = await t.deps.billing!.reconcile();
  assert.equal(result.failed, 0);
  const row = wsRow(workspace.id);
  assert.deepEqual([row.stripe_subscription_id, row.stripe_item_id, row.billing_status], ['sub_new', 'si_new', 'active']);
  assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 201);
  stripe.listed = [{ id: 'sub_wrong', customer: 'cus_1', status: 'active', items: { data: [{ id: 'si_w', quantity: 1, price: { id: 'price_other' } }] } }];
  t.db.prepare("UPDATE workspaces SET billing_status = 'canceled' WHERE id = ?").run(workspace.id);
  await t.deps.billing!.reconcile();
  assert.equal(wsRow(workspace.id).billing_status, 'canceled', 'a live subscription for another price is not adopted');
});

test('seat syncs coalesce per workspace and back off while Stripe fails', async () => {
  const { admin, workspace } = await subscribed();
  stripe.slow = true;
  const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com');
  stripe.calls.length = 0;
  t.db.prepare("INSERT INTO users (id, email, name, short_name, created_at) VALUES (900, 'x900@example.com', 'X', 'X', 0)").run();
  t.db.prepare("INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, 900, 'USER', 0)").run(workspace.id);
  for (let i = 0; i < 10; i++) t.deps.billing!.scheduleSeatSync(workspace.id);
  await t.deps.billing!.settled();
  assert.ok(quantities().length >= 1 && quantities().length <= 2, `ten schedules produced ${quantities().length} Stripe calls`);
  assert.ok(bea.user.id);

  stripe.slow = false;
  stripe.failQuantity = true;
  t.db.prepare('DELETE FROM workspace_users WHERE user_id = 900').run();
  const original = console.error;
  console.error = () => {};
  try {
    const before = quantities().length;
    t.deps.billing!.scheduleSeatSync(workspace.id);
    await t.deps.billing!.settled();
    const failedCalls = quantities().length;
    assert.equal(failedCalls, before + 1, 'the failing sync called Stripe once');
    for (let i = 0; i < 5; i++) t.deps.billing!.scheduleSeatSync(workspace.id);
    await t.deps.billing!.settled();
    assert.equal(quantities().length, failedCalls, 'no retries inside the backoff window');
  } finally {
    console.error = original;
  }
});

test('reconcile runs shortly after start and then on its interval', async () => {
  await subscribed();
  const listed = () => stripe.calls.filter((c) => c.fn === 'getSubscription').length;
  stripe.calls.length = 0;
  t.deps.billing!.startReconcile(20, 80);
  assert.equal(listed(), 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(listed(), 1, 'first run after the short delay');
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(listed() >= 2, 'then repeats');
  t.deps.billing!.stop();
  const settledAt = listed();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(listed(), settledAt, 'stop() ends the timers');
});

test('the Billing object does not expose its configuration or secrets', () => {
  const keys = Object.keys(t.deps.billing!);
  assert.equal(keys.includes('config'), false);
  assert.equal(JSON.stringify(t.deps.billing).includes('sk_test_x'), false);
  assert.equal(JSON.stringify(t.deps.billing).includes(SECRET), false);
});

test('workspace JSON carries readOnly only when billing is on', async () => {
  const { admin, workspace } = await setupAdmin(t);
  assert.equal(workspace.readOnly, false);
  assert.equal((await admin.get('/workspaces')).json.workspaces[0].readOnly, false);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gateSubscription(snapshot: StripeObject) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  stripe.getSubscription = async (id) => {
    stripe.calls.push({ fn: 'getSubscription', args: id });
    await gate;
    return snapshot;
  };
  const reading = async () => {
    while (!stripe.calls.some((c) => c.fn === 'getSubscription')) await sleep(1);
  };
  return { release, reading };
}

test('a Stripe read that started before a newer event was applied does not overwrite it', async () => {
  const { workspace } = await subscribed();
  const { release, reading } = gateSubscription({ ...stripe.sub, status: 'active' });
  const paid = webhook('invoice.paid', { subscription: 'sub_1', customer: 'cus_1' });
  await reading();
  const later = webhook('customer.subscription.updated', { ...stripe.sub, status: 'unpaid' }, { created: now() + 10 });
  await sleep(50);
  release();
  assert.deepEqual([(await paid).status, (await later).status], [200, 200]);
  assert.equal(wsRow(workspace.id).billing_status, 'unpaid');
});

test('reconcile does not write a subscription it read before a newer event was applied', async () => {
  const { workspace } = await subscribed();
  const { release, reading } = gateSubscription({ ...stripe.sub, status: 'active' });
  const reconciled = t.deps.billing!.reconcile();
  await reading();
  const later = webhook('customer.subscription.updated', { ...stripe.sub, status: 'unpaid' }, { created: now() + 10 });
  await sleep(50);
  release();
  assert.equal((await reconciled).failed, 0);
  assert.equal((await later).status, 200);
  assert.equal(wsRow(workspace.id).billing_status, 'unpaid');
});

test('a webhook whose Stripe read fails is answered 5xx and applied when Stripe retries it', async () => {
  const { workspace } = await subscribed();
  stripe.getSubscription = async () => {
    throw new StripeError(500, 'stripe down');
  };
  const original = console.error;
  console.error = () => {};
  try {
    const failed = await webhook('invoice.payment_failed', { subscription: 'sub_1', customer: 'cus_1' }, { id: 'evt_retry' });
    assert.equal(failed.status, 502, 'Stripe retries a 5xx, never a 400');
  } finally {
    console.error = original;
  }
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM stripe_events WHERE id = 'evt_retry'").get()!.n, 0);
  stripe.getSubscription = async () => ({ ...stripe.sub, status: 'past_due' });
  assert.equal((await webhook('invoice.payment_failed', { subscription: 'sub_1', customer: 'cus_1' }, { id: 'evt_retry' })).status, 200);
  assert.equal(wsRow(workspace.id).billing_status, 'past_due');
});

test('stop() leaves no seat sync running or scheduled', async () => {
  const { workspace } = await subscribed();
  t.db.prepare("INSERT INTO users (id, email, name, short_name, created_at) VALUES (900, 'x900@example.com', 'X', 'X', 0)").run();
  t.db.prepare("INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, 900, 'USER', 0)").run(workspace.id);
  stripe.slow = true;
  stripe.failQuantity = true;
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    t.deps.billing!.scheduleSeatSync(workspace.id);
    assert.equal(quantities().length, 1, 'the sync is in flight');
    t.deps.billing!.stop();
    await sleep(60);
    t.deps.billing!.scheduleSeatSync(workspace.id);
    await sleep(60);
  } finally {
    console.error = original;
  }
  assert.equal(quantities().length, 1, 'nothing calls Stripe after stop()');
  assert.deepEqual(errors, [], 'a sync cut short by stop() is not reported as a failure');
});

test('Stripe ids belong to one workspace at most, and migration 75 can run again', async () => {
  const { admin, workspace } = await subscribed();
  const second = (await admin.post('/workspaces', { name: 'Second' })).json.workspace;
  for (const column of ['stripe_customer_id', 'stripe_subscription_id', 'checkout_session_id']) {
    const value = String(wsRow(workspace.id)[column as keyof WorkspaceRow] ?? 'cs_shared');
    t.db.prepare(`UPDATE workspaces SET ${column} = ? WHERE id = ?`).run(value, workspace.id);
    assert.throws(() => t.db.prepare(`UPDATE workspaces SET ${column} = ? WHERE id = ?`).run(value, second.id), /UNIQUE/, column);
  }
  assert.equal(wsRow(second.id).stripe_customer_id, null, 'any number of workspaces can have no Stripe ids');
  const billingMigration = codeMigrations.find((m) => m.version === 75)!;
  billingMigration.up(t.db, {});
  billingMigration.up(t.db, {});
});

test('a malformed percent-encoding in a scoped path gets the answer it gets with billing off', async () => {
  const off = makeTestApp();
  try {
    const a = await setupAdmin(off);
    const b = await setupAdmin(t);
    for (const path of ['/threads/%ZZ/comments', '/jobs/%E0%A4%A/cancel']) {
      const control = await a.admin.post(path, { content: 'x' });
      const res = await b.admin.post(path, { content: 'x' });
      assert.notEqual(res.status, 500, path);
      assert.equal(res.status, control.status, path);
    }
  } finally {
    off.cleanup();
  }
});

test('only the exact Stripe webhook path skips the CSRF check', async () => {
  const res = await t.app.request('/api/v1/billing/stripe-webhook-other', { method: 'POST', body: '{}' });
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as any).error.code, 'csrf');
});

test('Twist DM import also checks a workspace named in the request', async () => {
  const real = { ...importRuntime };
  try {
    const { admin, workspace } = await setupAdmin(t);
    const bea = await inviteUser(t, admin, workspace.id, 'bea@example.com');
    t.db.prepare("INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id) VALUES ('twist', ?, 'workspace', '900', ?)").run(workspace.id, workspace.id);
    t.db.prepare("INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id) VALUES ('twist', ?, 'user', '501', ?)").run(workspace.id, bea.user.id);
    importRuntime.twistIdentity = (async () => ({ workspaceId: 900, userId: 501, email: '' })) as typeof importRuntime.twistIdentity;
    importRuntime.exportConversations = (async () => {
      throw new Error('a refused import must not start');
    }) as typeof importRuntime.exportConversations;
    t.db.prepare("UPDATE workspaces SET billing_status = 'canceled' WHERE id = ?").run(workspace.id);
    const res = await bea.client.post('/me/import/twist-conversations', { token: 'tok', workspaceId: workspace.id });
    assert.equal(res.status, 402);
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind LIKE 'import.%'").get()!.n, 0);
  } finally {
    Object.assign(importRuntime, real);
  }
});

const INBOUND = { inboundEmailDomain: 'in.example.com', inboundEmailSecret: ['inbound', 'billing', 'test', 'value', '0123456789'].join('-') };

async function inboundWorld() {
  const mailApp = makeTestApp({ billing, ...INBOUND }, stripe);
  const { admin, workspace } = await setupAdmin(mailApp);
  const thread = (await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'Roadmap', content: 'First' })).json.thread;
  const address = (await admin.post(`/threads/${thread.id}/email-address`)).json.address as string;
  const mail = (id: string) => [`From: admin@example.com`, `To: ${address}`, 'Subject: Hello', `Message-ID: <${id}@mail.example>`, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8', '', 'Hi there'].join('\r\n');
  const comments = () => (mailApp.db.prepare('SELECT count(*) AS n FROM comments WHERE thread_id = ?').get(thread.id) as { n: number }).n;
  const setStatus = (status: string) => mailApp.db.prepare('UPDATE workspaces SET billing_status = ? WHERE id = ?').run(status, workspace.id);
  return { mailApp, address, mail, comments, setStatus };
}

test('mail to a read-only workspace is answered 429 so the provider retries it, and posts once the workspace is paid', async () => {
  const w = await inboundWorld();
  try {
    const send = (body: string) => w.mailApp.app.request('/api/v1/inbound/email', {
      method: 'POST', headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${INBOUND.inboundEmailSecret}` }, body,
    });
    const before = w.comments();
    w.setStatus('canceled');
    const held = await send(w.mail('held-1'));
    assert.equal(held.status, 429);
    assert.equal(((await held.json()) as any).results[0].reason, 'read_only');
    assert.equal(w.comments(), before);
    w.setStatus('active');
    const retried = await send(w.mail('held-1'));
    assert.equal(retried.status, 200);
    assert.equal(((await retried.json()) as any).results[0].status, 'posted', 'the held message was not marked seen');
    assert.equal(w.comments(), before + 1);
  } finally {
    w.mailApp.cleanup();
  }
});

test('mail to a read-only workspace spends the per-address limit', async () => {
  const w = await inboundWorld();
  try {
    w.setStatus('canceled');
    const limits = { ...emailInLimits(), perAddress: new RateLimiter(1, 60_000) };
    const deliver = async (id: string) => (await receiveMail(w.mailApp.deps, limits, Buffer.from(w.mail(id)), [w.address], async (raw) => parseMail(raw)))![0]!.reason;
    assert.equal(await deliver('a'), 'read_only');
    assert.equal(await deliver('b'), 'rate_limited');
  } finally {
    w.mailApp.cleanup();
  }
});
