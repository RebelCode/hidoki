import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createHmac } from 'node:crypto';
import { createApp } from '../app.ts';
import { openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { Hub } from '../realtime/hub.ts';
import { databaseFile } from '../server.ts';
import { inviteUser, makeTestApp, setupAdmin, testConfig } from '../testing.ts';
import { setComplimentary } from './service.ts';
import type { StripeClient, StripeObject } from './stripe.ts';

const DAY = 86400;
const billing = { secretKey: 'sk_test_x', webhookSecret: 'whsec_test_secret', priceId: 'price_seat', trialDays: 14, graceDays: 7 };
const nowSec = () => Math.floor(Date.now() / 1000);

function recordingStripe() {
  const calls: string[] = [];
  const fail = (fn: string) => async (): Promise<never> => {
    calls.push(fn);
    throw new Error(`unexpected Stripe call ${fn}`);
  };
  const client: StripeClient = {
    async createCheckoutSession() {
      calls.push('checkout');
      return { url: 'https://checkout.example.com/s/1', id: 'cs_1', expiresAt: nowSec() + 3600 };
    },
    expireCheckoutSession: fail('expire'),
    listSubscriptions: fail('list'),
    createPortalSession: fail('portal'),
    getSubscription: fail('getSubscription'),
    setQuantity: fail('setQuantity'),
  };
  return { client, calls };
}

let stripe: ReturnType<typeof recordingStripe>;
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => {
  stripe = recordingStripe();
  t = makeTestApp({ billing }, stripe.client);
});
afterEach(() => t.cleanup());

const status = (db: { prepare(sql: string): { get(...a: unknown[]): unknown } }, id: number) =>
  db.prepare('SELECT billing_status AS status, trial_ends_at AS trialEndsAt FROM workspaces WHERE id = ?').get(id) as { status: string | null; trialEndsAt: number | null };

test('a workspace that existed before billing was switched on starts a full trial on its first request, then turns read-only', async () => {
  const { admin, workspace } = await setupAdmin(t);
  // What a workspace made while billing was off looks like.
  t.db.prepare('UPDATE workspaces SET billing_status = NULL, trial_ends_at = NULL WHERE id = ?').run(workspace.id);
  const res = await admin.get(`/workspaces/${workspace.id}/billing`);
  assert.equal(res.json.status, 'trialing');
  assert.ok(Math.abs(res.json.trialEndsAt - (nowSec() + 14 * DAY)) < 5);
  assert.equal(res.json.readOnly, false);
  t.db.prepare('UPDATE workspaces SET trial_ends_at = ? WHERE id = ?').run(nowSec() - 1, workspace.id);
  assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 402);
});

test('a complimentary workspace refuses checkout and never asks Stripe for anything', async () => {
  const { admin, workspace } = await setupAdmin(t);
  t.db.prepare("UPDATE workspaces SET billing_status = 'comp', trial_ends_at = NULL WHERE id = ?").run(workspace.id);
  const co = await admin.post(`/workspaces/${workspace.id}/billing/checkout`);
  assert.equal(co.status, 409);
  assert.equal(co.json.error?.code ?? co.json.code, 'complimentary');
  await inviteUser(t, admin, workspace.id, 'bea@example.com');
  await t.deps.billing!.settled();
  assert.deepEqual(stripe.calls, []);
});

test('Stripe never takes a complimentary workspace back: reconcile and webhooks for an old subscription leave it alone, and undo restores canceled', async () => {
  const old: StripeObject = { id: 'sub_old', customer: 'cus_old', status: 'unpaid', items: { data: [{ id: 'si_old', quantity: 1, price: { id: 'price_seat' } }] } };
  const client: StripeClient = {
    ...stripe.client,
    async getSubscription() {
      return old;
    },
    async listSubscriptions() {
      return [];
    },
  };
  const app = makeTestApp({ billing }, client);
  try {
    const { admin, workspace } = await setupAdmin(app);
    app.db.prepare("UPDATE workspaces SET billing_status = 'unpaid', stripe_subscription_id = 'sub_old', stripe_customer_id = 'cus_old' WHERE id = ?").run(workspace.id);
    assert.throws(() => setComplimentary(app.db, workspace.id, true), /live Stripe subscription/);
    app.db.prepare("UPDATE workspaces SET billing_status = 'canceled' WHERE id = ?").run(workspace.id);
    assert.equal(setComplimentary(app.db, workspace.id, true).billing_status, 'comp');

    await app.deps.billing!.reconcile();
    assert.equal(status(app.db, workspace.id).status, 'comp');
    const ts = nowSec();
    const body = JSON.stringify({ id: 'evt_comp_1', type: 'customer.subscription.updated', created: ts, data: { object: old } });
    const sig = `t=${ts},v1=${createHmac('sha256', billing.webhookSecret).update(`${ts}.${body}`).digest('hex')}`;
    const hook = await app.app.request('/api/v1/billing/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': sig, 'content-type': 'application/json' }, body });
    assert.equal(hook.status, 200);
    assert.equal(status(app.db, workspace.id).status, 'comp');
    assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 201);

    assert.equal(setComplimentary(app.db, workspace.id, false).billing_status, 'canceled');
    assert.equal((await admin.post(`/channels/${workspace.defaultChannelId}/threads`, { title: 'x', content: 'y' })).status, 402);
    assert.equal((await admin.post(`/workspaces/${workspace.id}/billing/checkout`)).status, 200);
  } finally {
    app.cleanup();
  }
});

test('billing-comp: list, comp a workspace made with billing off, refuse one with a live subscription, and undo', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hidoki-comp-'));
  try {
    const env = { PATH: process.env.PATH ?? '', HIDOKI_DATA_DIR: dir, HIDOKI_ADMIN_PASSWORD: 'correct horse battery' };
    const cli = (...a: string[]) => spawnSync(process.execPath, ['server/src/cli.ts', ...a], { env, encoding: 'utf8', cwd: path.resolve(import.meta.dirname, '../../..') });
    assert.equal(cli('create-admin', '--email', 'ops@example.com', '--name', 'Ops', '--workspace-name', 'Our team').status, 0);
    assert.equal(cli('create-admin', '--email', 'ops@example.com', '--name', 'Ops', '--workspace-name', 'Paying').status, 0);

    const comp = cli('billing-comp', '1');
    assert.equal(comp.status, 0, comp.stderr);
    assert.match(comp.stdout, /workspace 1 \(Our team\): billing status comp/);
    const list = cli('billing-comp', '--list');
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /^1\tcomp\t1 members\tOur team\n2\tnone\t1 members\tPaying\n$/);

    const file = openDb(databaseFile(dir));
    file.prepare("UPDATE workspaces SET billing_status = 'active', stripe_subscription_id = 'sub_live' WHERE id = 2").run();
    file.close();
    const refused = cli('billing-comp', '2');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /live Stripe subscription/);
    assert.notEqual(cli('billing-comp', '99').status, 0);

    // Billing switched on later: the comp workspace stays writable long after any trial would have ended.
    const db = openDb(databaseFile(dir));
    migrate(db);
    // Sessions outlive the jump forward in time below, so only billing can turn the write away.
    const config = testConfig({ billing, dataDir: dir, sessionLifetime: 120 * DAY, sessionMaxLifetime: 120 * DAY });
    const { app, deps } = createApp({ db, config, hub: new Hub(db), mailer: { enabled: false, send: async () => {} }, stripe: stripe.client });
    try {
      const login = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'hidoki' },
        body: JSON.stringify({ email: 'ops@example.com', password: 'correct horse battery' }),
      });
      assert.equal(login.status, 200, await login.clone().text());
      const { token } = (await login.json()) as { token: string };
      const call = (method: string, url: string, body?: unknown) => app.request('/api/v1' + url, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const state = (await (await call('GET', '/workspaces/1/billing')).json()) as any;
      assert.equal(state.status, 'comp');
      assert.equal(state.readOnly, false);
      assert.equal(state.readOnlyAt, null);
      assert.equal(state.trialEndsAt, null);
      const channelOf = (id: number) => (db.prepare('SELECT default_channel_id AS c FROM workspaces WHERE id = ?').get(id) as { c: number }).c;
      // Control: workspace 2, with no billing state, starts its trial now and is locked after the jump.
      db.prepare('UPDATE workspaces SET billing_status = NULL, stripe_subscription_id = NULL WHERE id = 2').run();
      assert.equal(((await (await call('GET', '/workspaces/2/billing')).json()) as any).status, 'trialing');
      const later = Date.now() + 60 * DAY * 1000;
      const realNow = Date.now;
      Date.now = () => later;
      try {
        assert.equal((await call('POST', `/channels/${channelOf(1)}/threads`, { title: 'still here', content: 'two months on' })).status, 201);
        assert.equal((await call('POST', `/channels/${channelOf(2)}/threads`, { title: 'locked', content: 'two months on' })).status, 402);
      } finally {
        Date.now = realNow;
      }
      assert.equal(status(db, 1).status, 'comp');
    } finally {
      deps.billing?.stop();
      db.close();
    }

    assert.equal(cli('billing-comp', '1', '--off').status, 0);
    const back = openDb(databaseFile(dir));
    assert.equal(status(back, 1).status, null);
    back.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
