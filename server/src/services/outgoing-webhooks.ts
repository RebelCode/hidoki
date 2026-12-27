import { createHmac } from 'node:crypto';
import { BRAND } from '../brand.ts';
import { LEGACY_WEBHOOK_EVENT_HEADER, LEGACY_WEBHOOK_SIGNATURE_HEADER } from '../legacy.ts';
import type { Config } from '../config.ts';
import { all, committed, jsonParse, one, type DB } from '../db/db.ts';
import { canSeeChannel, canSeeConversation, isAdmin } from '../permissions.ts';
import { checkOutboundUrl, postPinned, resolvePinned, SsrfError, systemLookup, type Lookup } from './ssrf.ts';
import { openStored, webhookSecretAad } from './stored-secrets.ts';

export const WEBHOOK_EVENTS = ['thread.created', 'comment.created', 'message.created'] as const;
export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

export type WebhookEvent = {
  event: WebhookEventName;
  workspaceId: number;
  channelId?: number;
  conversationId?: number;
  data: unknown;
};

export { checkOutboundUrl as checkWebhookUrl, isBlockedIp, SsrfError, type Lookup } from './ssrf.ts';

class HookRevoked extends Error {}

export type DeliveryResult = { hookId: number; ok: boolean; attempts: number; status: number | null; error?: string };

export type OutgoingOptions = {
  lookup?: Lookup;
  allowPrivateNetwork?: boolean;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  onResult?: (r: DeliveryResult) => void;
};

type HookRow = { id: number; workspace_id: number; target_url: string; events: string; secret: string; created_by: number | null; active: number };

export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export function createOutgoingWebhooks(deps: { db: DB; config: Pick<Config, 'allowHttpWebhooks' | 'secretKey' | 'secretKeyPrevious'> }, opts: OutgoingOptions = {}) {
  const { db, config } = deps;
  const delays = opts.retryDelaysMs ?? [1000, 5000, 30000];
  const timeoutMs = opts.timeoutMs ?? 10000;
  const pending = new Set<Promise<void>>();

  const mayReceive = (hook: HookRow, e: WebhookEvent) => {
    if (hook.created_by == null || !isAdmin(db, hook.workspace_id, hook.created_by)) return false;
    if (e.channelId != null) return canSeeChannel(db, hook.created_by, e.channelId);
    if (e.conversationId != null) return canSeeConversation(db, hook.created_by, e.conversationId);
    return false;
  };

  const fresh = (hook: HookRow, e: WebhookEvent): HookRow => {
    const row = one<HookRow>(db, 'SELECT * FROM outgoing_webhooks WHERE id = ? AND active = 1 AND migrated_to IS NULL', hook.id);
    if (!row || !mayReceive(row, e)) throw new HookRevoked('Webhook was removed or lost access');
    return row;
  };

  async function attempt(first: HookRow, body: string, e: WebhookEvent): Promise<number> {
    const hook = fresh(first, e);
    const url = checkOutboundUrl(hook.target_url, { allowHttp: config.allowHttpWebhooks, allowPrivate: opts.allowPrivateNetwork });
    const pin = await resolvePinned(url, opts.lookup ?? systemLookup, opts.allowPrivateNetwork ?? false);
    const current = fresh(hook, e);
    const secret = openStored(config, webhookSecretAad(current.id), current.secret);
    if (secret === null) throw new HookRevoked("Webhook secret can't be decrypted with HIDOKI_SECRET_KEY");
    const res = await postPinned(url, pin, body, {
      'content-type': 'application/json',
      'user-agent': `${BRAND.slug}-webhook`,
      [`x-${BRAND.slug}-event`]: e.event,
      [`x-${BRAND.slug}-signature`]: signBody(secret, body),
      // Compat: receivers written before the rename read these; sent alongside for one release.
      [LEGACY_WEBHOOK_EVENT_HEADER]: e.event,
      [LEGACY_WEBHOOK_SIGNATURE_HEADER]: signBody(secret, body),
    }, timeoutMs);
    return res.status;
  }

  async function deliver(hook: HookRow, e: WebhookEvent): Promise<DeliveryResult> {
    const body = JSON.stringify({ event: e.event, workspaceId: e.workspaceId, data: e.data });
    let status: number | null = null;
    let error: string | undefined;
    let n = 0;
    for (; n <= delays.length; n++) {
      if (n > 0) await new Promise((r) => setTimeout(r, delays[n - 1]));
      try {
        status = await attempt(hook, body, e);
        error = undefined;
        if (status >= 200 && status < 300) return { hookId: hook.id, ok: true, attempts: n + 1, status };
        error = `HTTP ${status}`;
        if (status < 500 && status !== 408 && status !== 429) break;
      } catch (err) {
        status = null;
        error = err instanceof Error ? err.message : String(err);
        if (err instanceof SsrfError || err instanceof HookRevoked) break;
      }
    }
    return { hookId: hook.id, ok: false, attempts: Math.min(n + 1, delays.length + 1), status, error };
  }

  return {
    emit(e: WebhookEvent): void {
      const hooks = all<HookRow>(db, 'SELECT * FROM outgoing_webhooks WHERE workspace_id = ? AND active = 1 AND migrated_to IS NULL', e.workspaceId)
        .filter((h) => jsonParse<string[]>(h.events, []).includes(e.event) && mayReceive(h, e));
      if (!hooks.length) return;
      // Sent once the write commits, and dropped if it rolls back.
      const go = committed(db);
      for (const hook of hooks) {
        const p = go.then(async (ok) => {
          if (!ok) return;
          const r = await deliver(hook, e);
          if (opts.onResult) opts.onResult(r);
          else if (!r.ok) console.warn(`outgoing webhook ${r.hookId} failed after ${r.attempts} attempts: ${r.error}`);
        }).finally(() => pending.delete(p));
        pending.add(p);
      }
    },
    async idle(): Promise<void> {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}

export type OutgoingWebhooks = ReturnType<typeof createOutgoingWebhooks>;

const registry = new WeakMap<DB, OutgoingWebhooks>();

const tapped = new WeakSet<object>();

type EventsLike = {
  toThread(threadId: number, type: string, data: unknown): void;
  toChannel(channelId: number, type: string, data: unknown, alsoUserIds?: number[]): void;
};

function tapCreatedEvents(db: DB, events: EventsLike) {
  if (tapped.has(events)) return;
  tapped.add(events);
  const forward = (type: string, data: unknown) => {
    if (type !== 'thread.created' && type !== 'comment.created') return;
    const d = data as { workspaceId: number; channelId: number; systemMessage?: unknown };
    if (d.systemMessage) return;
    emitWebhookEvent(db, { event: type, workspaceId: d.workspaceId, channelId: d.channelId, data });
  };
  const toThread = events.toThread.bind(events);
  const toChannel = events.toChannel.bind(events);
  events.toThread = (threadId, type, data) => {
    toThread(threadId, type, data);
    forward(type, data);
  };
  events.toChannel = (channelId, type, data, also) => {
    toChannel(channelId, type, data, also);
    forward(type, data);
  };
}

export function registerOutgoingWebhooks(deps: { db: DB; config: Config; events?: EventsLike }, opts?: OutgoingOptions): OutgoingWebhooks {
  const service = createOutgoingWebhooks(deps, opts);
  registry.set(deps.db, service);
  if (deps.events) tapCreatedEvents(deps.db, deps.events);
  return service;
}

export function emitWebhookEvent(db: DB, e: WebhookEvent): void {
  registry.get(db)?.emit(e);
}
