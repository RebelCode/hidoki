import { createHmac, timingSafeEqual } from 'node:crypto';
import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { WorkspaceRow } from '../db/rows.ts';
import type { BillingConfig } from '../config.ts';
import { conflict, HttpError } from '../errors.ts';
import { DAY, isReadOnly, mapStripeStatus, readOnlyAt, type BillingStatus } from './policy.ts';
import type { StripeClient, StripeObject } from './stripe.ts';

export const SIGNATURE_TOLERANCE = 300;

export function verifyStripeSignature(rawBody: string, header: string | null | undefined, secret: string, nowSec: number): boolean {
  if (!header) return false;
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=');
    if (k?.trim() === 't' && v) timestamp = v.trim();
    else if (k?.trim() === 'v1' && v) signatures.push(v.trim());
  }
  const t = Number(timestamp);
  if (!timestamp || !Number.isFinite(t) || Math.abs(nowSec - t) > SIGNATURE_TOLERANCE) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  return signatures.some((s) => {
    const given = Buffer.from(s, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export type BillingState = {
  enabled: true;
  status: BillingStatus;
  trialEndsAt: number | null;
  currentPeriodEnd: number | null;
  seats: number;
  billableMembers: number;
  readOnly: boolean;
  readOnlyAt: number | null;
  hasSubscription: boolean;
};

export type WebhookResult = { status: 200 | 400; duplicate?: boolean; workspaceId?: number | null };

const LIVE = new Set<string>(['trialing', 'active', 'past_due', 'incomplete']);
const SERVING = new Set<string>(['trialing', 'active', 'past_due']);
const MAX_BACKOFF_MS = 15 * 60 * 1000;

// Works with billing on or off, so a workspace can be made complimentary before billing is switched on.
export function setComplimentary(db: DB, id: number, on: boolean): WorkspaceRow {
  const w = one<WorkspaceRow>(db, 'SELECT * FROM workspaces WHERE id = ?', id);
  if (!w) throw new Error(`No workspace ${id}`);
  if (on) {
    if (w.stripe_subscription_id && w.billing_status !== 'canceled' && w.billing_status !== 'comp') {
      throw new Error(`Workspace ${id} has a live Stripe subscription (${w.stripe_subscription_id}); cancel it in Stripe first`);
    }
    run(db, "UPDATE workspaces SET billing_status = 'comp', trial_ends_at = NULL, past_due_since = NULL WHERE id = ?", id);
  } else if (w.billing_status === 'comp') {
    // Back to no billing state, so the next request with billing on starts a trial. A workspace whose
    // subscription was canceled goes back to canceled instead, and subscribes again from Billing.
    run(db, 'UPDATE workspaces SET billing_status = ? WHERE id = ?', w.stripe_subscription_id ? 'canceled' : null, id);
  }
  return one<WorkspaceRow>(db, 'SELECT * FROM workspaces WHERE id = ?', id)!;
}

type SyncState = { running: Promise<void> | null; dirty: boolean; failures: number; timer: ReturnType<typeof setTimeout> | null };

export function createBilling(db: DB, cfg: BillingConfig, stripe: StripeClient) {
  const getRow = (id: number) => one<WorkspaceRow>(db, 'SELECT * FROM workspaces WHERE id = ?', id);

  const trialEndsAt = () => now() + cfg.trialDays * DAY;

  const trialEndsAtFor = (userId: number): number => {
    const had = one(db,
      `SELECT 1 FROM workspaces w WHERE w.creator = ? OR EXISTS
         (SELECT 1 FROM workspace_users wu WHERE wu.workspace_id = w.id AND wu.user_id = ? AND wu.role = 'ADMIN') LIMIT 1`, userId, userId);
    return had ? now() : trialEndsAt();
  };

  const ensureTrial = (id: number): WorkspaceRow | undefined => {
    run(db, "UPDATE workspaces SET billing_status = 'trialing', trial_ends_at = ? WHERE id = ? AND billing_status IS NULL", trialEndsAt(), id);
    return getRow(id);
  };

  const billableMembers = (id: number): number => one<{ n: number }>(db,
    `SELECT count(*) AS n FROM workspace_users wu JOIN users u ON u.id = wu.user_id
     WHERE wu.workspace_id = ? AND wu.removed = 0 AND wu.role != 'GUEST' AND u.removed = 0 AND u.pending = 0 AND u.bot = 0`, id)!.n;

  const readOnlyRow = (w: WorkspaceRow) => isReadOnly(w, cfg.graceDays, now());

  const isReadOnlyWorkspace = (id: number): boolean => {
    const w = ensureTrial(id);
    return !!w && readOnlyRow(w);
  };

  const state = (id: number): BillingState | null => {
    const w = ensureTrial(id);
    if (!w) return null;
    return {
      enabled: true,
      status: (w.billing_status ?? 'trialing') as BillingStatus,
      trialEndsAt: w.trial_ends_at,
      currentPeriodEnd: w.current_period_end,
      seats: w.billing_seats,
      billableMembers: billableMembers(id),
      readOnly: readOnlyRow(w),
      readOnlyAt: readOnlyAt(w, cfg.graceDays, now()),
      hasSubscription: w.stripe_subscription_id !== null,
    };
  };

  const assertWritable = (id: number) => {
    if (isReadOnlyWorkspace(id)) {
      throw new HttpError(402, 'payment_required', 'This workspace is read-only until its subscription is back in good standing. An admin can fix this under Billing settings.');
    }
  };

  const setStatus = (id: number, status: BillingStatus) => {
    const w = getRow(id)!;
    const since = status !== 'past_due' ? null : w.billing_status === 'past_due' && w.past_due_since !== null ? w.past_due_since : now();
    run(db, 'UPDATE workspaces SET billing_status = ?, past_due_since = ? WHERE id = ?', status, since, id);
  };

  const seatItem = (sub: StripeObject): StripeObject | undefined => sub.items?.data?.find((i: StripeObject) => i.price?.id === cfg.priceId);

  const acceptable = (w: WorkspaceRow, sub: StripeObject): boolean => {
    if (w.billing_status === 'comp') {
      console.error(`ignoring subscription ${String(sub.id)} for workspace ${w.id}: it is complimentary`);
      return false;
    }
    if (String(sub.id) === w.stripe_subscription_id) return true;
    if (w.stripe_subscription_id && w.billing_status && LIVE.has(w.billing_status)) {
      console.error(`ignoring subscription ${String(sub.id)} for workspace ${w.id}: it already has a live subscription`);
      return false;
    }
    if (!seatItem(sub)) {
      console.error(`ignoring subscription ${String(sub.id)} for workspace ${w.id}: it is not for the configured price`);
      return false;
    }
    return true;
  };

  const applySubscription = (id: number, sub: StripeObject, eventAt: number | null): boolean => {
    const w = getRow(id)!;
    if (!acceptable(w, sub)) return false;
    const item = seatItem(sub) ?? sub.items?.data?.[0];
    const status = sub.status === 'deleted' ? 'canceled' : mapStripeStatus(sub.status);
    const periodEnd = sub.current_period_end ?? item?.current_period_end ?? null;
    run(db,
      `UPDATE workspaces SET stripe_customer_id = coalesce(?, stripe_customer_id), stripe_subscription_id = ?, stripe_item_id = coalesce(?, stripe_item_id),
         current_period_end = coalesce(?, current_period_end), billing_seats = coalesce(?, billing_seats),
         billing_event_at = max(billing_event_at, ?), checkout_session_id = NULL, checkout_expires_at = NULL WHERE id = ?`,
      typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? null), String(sub.id), item?.id ?? null,
      typeof periodEnd === 'number' ? periodEnd : null, typeof item?.quantity === 'number' ? item.quantity : null, eventAt ?? 0, id);
    if (status) setStatus(id, status);
    return true;
  };

  const findWorkspace = (o: { subscriptionId?: unknown; customerId?: unknown; metadataId?: unknown }): number | null => {
    if (typeof o.subscriptionId === 'string') {
      const r = one<{ id: number }>(db, 'SELECT id FROM workspaces WHERE stripe_subscription_id = ?', o.subscriptionId);
      if (r) return r.id;
    }
    if (typeof o.customerId === 'string') {
      const r = one<{ id: number }>(db, 'SELECT id FROM workspaces WHERE stripe_customer_id = ?', o.customerId);
      if (r) return r.id;
    }
    const meta = Number(o.metadataId);
    if (Number.isSafeInteger(meta) && meta > 0) return getRow(meta)?.id ?? null;
    return null;
  };

  const idOf = (v: unknown): string | null => {
    const id = typeof v === 'string' ? v : (v as StripeObject | null)?.id;
    return typeof id === 'string' ? id : null;
  };

  const locate = (type: string, obj: StripeObject, created: number): { workspaceId: number | null; fetchId: string | null } => {
    switch (type) {
      case 'checkout.session.completed': {
        if (obj.mode !== 'subscription' || typeof obj.subscription !== 'string') return { workspaceId: null, fetchId: null };
        const workspaceId = findWorkspace({ subscriptionId: obj.subscription, customerId: obj.customer, metadataId: obj.client_reference_id ?? obj.metadata?.workspace_id });
        return { workspaceId, fetchId: workspaceId === null ? null : obj.subscription };
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const workspaceId = findWorkspace({ subscriptionId: obj.id, customerId: obj.customer, metadataId: obj.metadata?.workspace_id });
        const tie = workspaceId !== null && created === getRow(workspaceId)!.billing_event_at;
        return { workspaceId, fetchId: tie ? idOf(obj) : null };
      }
      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const subId = idOf(obj.subscription ?? obj.parent?.subscription_details?.subscription);
        const workspaceId = findWorkspace({ subscriptionId: subId, customerId: obj.customer });
        return { workspaceId, fetchId: workspaceId === null ? null : subId };
      }
      default:
        return { workspaceId: null, fetchId: null };
    }
  };

  // Webhooks and reconcile read a subscription from Stripe and then write it. One at a time, so a read
  // that started before another event was applied can't land on top of it.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  function handleWebhook(rawBody: string, signature: string | null | undefined, nowSec = now()): Promise<WebhookResult> {
    return serial(() => applyWebhook(rawBody, signature, nowSec));
  }

  async function applyWebhook(rawBody: string, signature: string | null | undefined, nowSec: number): Promise<WebhookResult> {
    if (!verifyStripeSignature(rawBody, signature, cfg.webhookSecret, nowSec)) return { status: 400 };
    let event: StripeObject;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return { status: 400 };
    }
    if (typeof event.id !== 'string' || typeof event.type !== 'string' || !event.data?.object) return { status: 400 };
    if (one(db, 'SELECT 1 FROM stripe_events WHERE id = ?', event.id)) return { status: 200, duplicate: true };

    const obj: StripeObject = event.data.object;
    const created = typeof event.created === 'number' ? event.created : nowSec;
    const planned = locate(event.type, obj, created);
    const fetched = planned.fetchId ? await stripe.getSubscription(planned.fetchId) : null;

    return tx(db, () => {
      const seen = run(db, 'INSERT OR IGNORE INTO stripe_events (id, type, processed_at) VALUES (?, ?, ?)', event.id, event.type, nowSec);
      if (!seen.changes) return { status: 200, duplicate: true } as WebhookResult;
      const { workspaceId } = locate(event.type, obj, created);
      if (workspaceId === null) return { status: 200, workspaceId } as WebhookResult;
      switch (event.type) {
        case 'checkout.session.completed':
          if (fetched) applySubscription(workspaceId, { ...fetched, customer: fetched.customer ?? obj.customer }, null);
          break;
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          if (created < getRow(workspaceId)!.billing_event_at) break;
          const sub = fetched ?? (event.type.endsWith('deleted') ? { ...obj, status: 'deleted' } : obj);
          applySubscription(workspaceId, sub, created);
          break;
        }
        case 'invoice.paid':
        case 'invoice.payment_failed':
          if (fetched) applySubscription(workspaceId, fetched, null);
          break;
      }
      return { status: 200, workspaceId } as WebhookResult;
    });
  }

  const loadWorkspace = (id: number) => {
    const w = ensureTrial(id);
    if (!w) throw new HttpError(404, 'not_found', 'Workspace not found');
    return w;
  };

  const checkingOut = new Set<number>();

  async function checkout(id: number, email: string, publicUrl: string): Promise<{ url: string }> {
    const subscribed = (w: WorkspaceRow) => !!w.stripe_subscription_id && w.billing_status !== 'canceled';
    let w = loadWorkspace(id);
    if (w.billing_status === 'comp') throw conflict('This workspace is complimentary and has nothing to pay for', 'complimentary');
    if (subscribed(w)) throw conflict('This workspace already has a subscription; manage it from the billing portal', 'already_subscribed');
    if (checkingOut.has(id)) throw conflict('A checkout is already being created for this workspace', 'checkout_open');
    checkingOut.add(id);
    try {
      if (w.checkout_session_id && (w.checkout_expires_at ?? 0) > now()) {
        try {
          await stripe.expireCheckoutSession(w.checkout_session_id);
        } catch {
          throw conflict('A checkout is already open for this workspace; finish it or try again shortly', 'checkout_open');
        }
        w = loadWorkspace(id);
        if (subscribed(w)) throw conflict('This workspace already has a subscription; manage it from the billing portal', 'already_subscribed');
      }
      const base = `${publicUrl}/settings/billing`;
      const session = await stripe.createCheckoutSession({
        priceId: cfg.priceId,
        quantity: Math.max(1, billableMembers(id)),
        workspaceId: id,
        customerId: w.stripe_customer_id,
        email,
        successUrl: `${base}?checkout=success&workspace=${id}`,
        cancelUrl: `${base}?checkout=cancel&workspace=${id}`,
      });
      run(db, 'UPDATE workspaces SET checkout_session_id = ?, checkout_expires_at = ? WHERE id = ?', session.id, session.expiresAt, id);
      return { url: session.url };
    } finally {
      checkingOut.delete(id);
    }
  }

  async function portal(id: number, publicUrl: string): Promise<{ url: string }> {
    const w = loadWorkspace(id);
    if (!w.stripe_customer_id) throw conflict('This workspace has no billing account yet', 'no_customer');
    return stripe.createPortalSession({ customerId: w.stripe_customer_id, returnUrl: `${publicUrl}/settings/billing` });
  }

  async function syncSeats(id: number): Promise<boolean> {
    const w = getRow(id);
    if (!w?.stripe_subscription_id || !w.billing_status || !LIVE.has(w.billing_status)) return false;
    const quantity = Math.max(1, billableMembers(id));
    if (quantity === w.billing_seats) return false;
    let itemId = w.stripe_item_id;
    if (!itemId) {
      itemId = seatItem(await stripe.getSubscription(w.stripe_subscription_id))?.id ?? null;
      if (!itemId) throw new Error(`subscription of workspace ${id} has no seat item`);
    }
    await stripe.setQuantity({ subscriptionId: w.stripe_subscription_id, itemId, quantity });
    run(db, 'UPDATE workspaces SET billing_seats = ?, stripe_item_id = ? WHERE id = ?', quantity, itemId, id);
    return true;
  }

  const syncs = new Map<number, SyncState>();

  let stopped = false;

  async function pump(id: number, s: SyncState): Promise<void> {
    try {
      do {
        s.dirty = false;
        await syncSeats(id);
        s.failures = 0;
      } while (s.dirty);
    } catch (err) {
      if (stopped) return;
      s.failures++;
      console.error(`seat sync failed for workspace ${id}`, err);
      s.timer = setTimeout(() => {
        s.timer = null;
        scheduleSeatSync(id);
      }, Math.min(2 ** s.failures * 1000, MAX_BACKOFF_MS));
      s.timer.unref?.();
    } finally {
      s.running = null;
      if (!s.timer && !s.dirty) syncs.delete(id);
    }
  }

  function scheduleSeatSync(id: number): void {
    if (stopped) return;
    let s = syncs.get(id);
    if (!s) syncs.set(id, (s = { running: null, dirty: false, failures: 0, timer: null }));
    if (s.running) {
      s.dirty = true;
      return;
    }
    if (s.timer) return;
    s.running = pump(id, s);
  }

  const settled = () => Promise.all([...syncs.values()].map((s) => s.running)).then(() => {});

  async function reconcile(): Promise<{ checked: number; fixed: number; failed: number }> {
    const rows = all<{ id: number; customer: string | null; sub: string | null; status: string | null }>(db,
      `SELECT id, stripe_customer_id AS customer, stripe_subscription_id AS sub, billing_status AS status FROM workspaces
       WHERE stripe_subscription_id IS NOT NULL OR stripe_customer_id IS NOT NULL ORDER BY id`);
    let fixed = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        await serial(async () => {
          if (row.sub && row.status !== 'canceled') {
            const sub = await stripe.getSubscription(row.sub);
            tx(db, () => applySubscription(row.id, sub, null));
          } else if (row.customer) {
            const live = (await stripe.listSubscriptions({ customerId: row.customer, priceId: cfg.priceId }))
              .find((s) => SERVING.has(String(s.status)) && seatItem(s));
            if (live) tx(db, () => applySubscription(row.id, live, null));
          }
        });
        if (await syncSeats(row.id)) fixed++;
      } catch (err) {
        failed++;
        console.error(`billing reconcile failed for workspace ${row.id}`, err);
      }
    }
    return { checked: rows.length, fixed, failed };
  }

  const timers: ReturnType<typeof setTimeout>[] = [];

  function startReconcile(firstMs = 60_000, everyMs = 6 * 3600 * 1000): void {
    const tick = () => void reconcile().catch((err: unknown) => console.error('billing reconcile failed', err));
    const first = setTimeout(tick, firstMs);
    const every = setInterval(tick, everyMs);
    first.unref?.();
    every.unref?.();
    timers.push(first, every);
  }

  function stop(): void {
    stopped = true;
    for (const t of timers.splice(0)) {
      clearTimeout(t);
      clearInterval(t);
    }
    for (const s of syncs.values()) if (s.timer) clearTimeout(s.timer);
    syncs.clear();
  }

  return {
    trialEndsAtFor,
    state,
    billableMembers,
    isReadOnly: (w: WorkspaceRow) => readOnlyRow(w),
    isReadOnlyWorkspace,
    assertWritable,
    handleWebhook,
    checkout,
    portal,
    syncSeats,
    scheduleSeatSync,
    settled,
    reconcile,
    startReconcile,
    stop,
  };
}

export type Billing = ReturnType<typeof createBilling>;