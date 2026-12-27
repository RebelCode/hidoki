import { createHmac, randomBytes } from 'node:crypto';
import { CURRENT_VERSION, LEGACY_VERSION } from '../api/versions.ts';
import { hasScope, narrowToMinter, SCOPES, type Credential } from '../auth/credentials.ts';
import { legacyRetired } from '../auth/sessions.ts';
import { BRAND } from '../brand.ts';
import { twistHookBody } from '../compat/hooks.ts';
import { LEGACY_WEBHOOK_EVENT_HEADER, LEGACY_WEBHOOK_SIGNATURE_HEADER } from '../legacy.ts';
import type { Config } from '../config.ts';
import { now as wallClock, jsonParse, one, all, run, tx, type DB } from '../db/db.ts';
import { isAdmin, workspaceRole } from '../permissions.ts';
import { blockView, DROP } from './blocks.ts';
import { EPHEMERAL_TYPES, eventLogFor, readScopeFor, Viewer, type Audience, type EventRow } from './event-log.ts';
import { signBody } from './outgoing-webhooks.ts';
import { checkOutboundUrl, postPinned, resolvePinned, SsrfError, systemLookup, type Addr, type Lookup } from './ssrf.ts';
import { addStoredSecretSource, openStored, sealStored, webhookSecretAad } from './stored-secrets.ts';

// Thin, signed, durable webhooks for agents (API-SPEC 3.10). The webhook_deliveries_enqueue trigger
// writes a delivery row in the same transaction as each event; a worker claims due rows with a
// lease, sends outside any transaction, and records the outcome. Every attempt reauthorizes.

export const RETRY_SCHEDULE_SEC = [0, 30, 120, 600, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600, 24 * 3600];
export const LEASE_SEC = 60;
export const CLAIM_BATCH = 50;
export const SEND_TIMEOUT_MS = 10_000;
export const ROTATION_OVERLAP_SEC = 24 * 3600;
export const DISABLE_AFTER_SEC = 3 * 24 * 3600;
const MAX_RETRY_AFTER_SEC = 24 * 3600;
const FINISHED_RETENTION_SEC = 30 * 24 * 3600;
const PRUNE_EVERY_SEC = 3600;
const PRUNE_CHUNK = 1000;
const SECRET_PREFIX = 'whsec_';
const TYPE = /^[a-z_]+\.([a-z_]+|\*)$/;

type KeyConfig = Pick<Config, 'secretKey' | 'secretKeyPrevious'>;
type WebhookConfig = KeyConfig & Pick<Config, 'allowHttpWebhooks' | 'publicUrl'>;

export type EndpointRow = {
  id: number; workspace_id: number; owner_user_id: number; url: string; types: string; description: string; secret: string;
  previous_secret: string | null; previous_secret_expires_at: number | null; api_version: string; status: 'enabled' | 'disabled';
  scopes: string; channel_ids: string | null; credential_id: number | null;
  kind: 'owned' | 'workspace' | 'legacy' | 'twist'; conversation_ids: string | null; payload: 'thin' | 'full'; filter: string | null;
  disabled_reason: string | null; failing_since: number | null; created_by: number | null; created_at: number; updated_at: number;
};

export type DeliveryRow = {
  id: number; endpoint_id: number; event_id: string; event_type: string; payload: string | null;
  status: 'pending' | 'delivered' | 'failed' | 'dropped'; attempt: number; next_attempt_at: number; lease_until: number | null;
  lease_owner: string | null; last_status: number | null; last_error: string | null; created_at: number; updated_at: number;
  manual: number;
};

export type SendRequest = { url: URL; pin: Addr; body: string; headers: Record<string, string>; timeoutMs: number };
export type SendResult = { status: number; headers: Record<string, string | undefined> };
export type Sender = (req: SendRequest) => Promise<SendResult>;

const secretAad = (id: number) => `webhook_endpoints:secret:${id}`;
const previousAad = (id: number) => `webhook_endpoints:previous_secret:${id}`;

addStoredSecretSource((db) => {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'webhook_endpoints'")) return [];
  return all<{ id: number; secret: string; previous_secret: string | null }>(db, 'SELECT id, secret, previous_secret FROM webhook_endpoints')
    .flatMap((e) => [
      { aad: secretAad(e.id), value: e.secret, save: (v: string) => run(db, 'UPDATE webhook_endpoints SET secret = ? WHERE id = ?', v, e.id) },
      { aad: previousAad(e.id), value: e.previous_secret, save: (v: string) => run(db, 'UPDATE webhook_endpoints SET previous_secret = ? WHERE id = ?', v, e.id) },
    ]);
});

// Network settings for a database: tests and self-hosted setups inject a resolver; private
// addresses stay refused unless code (never config) allows them.
type Network = { lookup?: Lookup; allowPrivateNetwork?: boolean };
const networks = new WeakMap<DB, Network>();
export function configureWebhooks(db: DB, network: Network): void {
  networks.set(db, network);
}

// The check at creation: https (or http with HIDOKI_ALLOW_HTTP_WEBHOOKS), and a host that resolves to
// public addresses only. Every attempt repeats it with pinned DNS.
export async function checkEndpointUrl(db: DB, config: Pick<Config, 'allowHttpWebhooks'>, raw: string): Promise<URL> {
  const network = networks.get(db) ?? {};
  const allowPrivate = network.allowPrivateNetwork ?? false;
  const url = checkOutboundUrl(raw, { allowHttp: config.allowHttpWebhooks, allowPrivate });
  const lookup = network.lookup ?? systemLookup;
  await resolvePinned(url, (host) => lookup(host).catch(() => { throw new SsrfError('Host did not resolve'); }), allowPrivate);
  return url;
}

// An event type an endpoint may subscribe to: one the log persists and a read scope covers.
export function subscribableType(type: string): boolean {
  if (!TYPE.test(type) || EPHEMERAL_TYPES.has(type)) return false;
  if (type.endsWith('.*') && [...EPHEMERAL_TYPES].some((e) => e.startsWith(type.slice(0, -1)))) return false;
  return readScopeFor({ type, channelId: null, conversationId: null }) !== null;
}

export const newWebhookSecret = () => SECRET_PREFIX + randomBytes(24).toString('base64');

// Standard Webhooks: base64 HMAC-SHA256, keyed with the decoded secret, over "id.timestamp.body".
export function signStandard(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

// What an endpoint may ever deliver: the read scopes and channel list of the credential that made
// it, intersected at each attempt with what its owner can see then.
export type Reach = { scopes: readonly string[]; channelIds: readonly number[] | null };

// approvals:request is the read scope for approval.* events (readScopeFor), so it belongs here too.
export const READ_SCOPES: readonly string[] = SCOPES.filter((s) => (s.endsWith(':read') && s !== 'audit:read') || s === 'approvals:request');

// The read scopes an endpoint subscribed to types needs: events:read and each type's own scope.
export function scopesFor(types: readonly string[]): string[] {
  return [...new Set(['events:read', ...types.map((type) => readScopeFor({ type, channelId: null, conversationId: null })!)])];
}

// A list narrowed only by an agent key's minter isn't stored: delivery narrows again each time.
export function reachOf(credential: Credential): Reach {
  const channelIds = credential.channelIds && !credential.minterNarrowed ? [...credential.channelIds] : null;
  return { scopes: READ_SCOPES.filter((s) => hasScope(credential, s)), channelIds };
}

// What a Twist subscription narrows itself to, on top of its reach.
export type HookFilter = { channelId: number | null; threadId: number | null; conversationId: number | null };

export type NewEndpoint = {
  workspaceId: number; ownerUserId: number; url: string; types: readonly string[]; description?: string; createdBy: number | null; apiVersion?: string;
  reach: Reach;
  // The stored credential that created it (null for a session). The endpoint stops with it.
  credentialId?: number | null;
  // A workspace endpoint's grants: the channels and conversations it may deliver from.
  kind?: EndpointRow['kind'];
  grants?: { channelIds: readonly number[]; conversationIds: readonly number[] };
  payload?: EndpointRow['payload'];
  filter?: HookFilter;
  // A legacy hook moving over keeps the secret its receiver already verifies with.
  secret?: string;
};

export function insertEndpoint(db: DB, config: KeyConfig, e: NewEndpoint): { id: number; secret: string } {
  const secret = e.secret ?? newWebhookSecret();
  const t = wallClock();
  const kind = e.kind ?? 'owned';
  const channelIds = kind === 'workspace' ? [...new Set(e.grants?.channelIds ?? [])] : e.reach.channelIds;
  const conversationIds = kind === 'workspace' ? [...new Set(e.grants?.conversationIds ?? [])] : null;
  return tx(db, () => {
    const res = run(db,
      `INSERT INTO webhook_endpoints (workspace_id, owner_user_id, url, types, description, secret, api_version, created_by, created_at, updated_at,
         scopes, channel_ids, credential_id, kind, conversation_ids, payload, filter) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      e.workspaceId, e.ownerUserId, e.url, JSON.stringify([...new Set(e.types)]), e.description ?? '', e.apiVersion ?? CURRENT_VERSION,
      e.createdBy, t, t, e.reach.scopes.filter((s) => READ_SCOPES.includes(s)).join(' '),
      channelIds ? JSON.stringify(channelIds) : null, e.credentialId ?? null, kind,
      conversationIds ? JSON.stringify(conversationIds) : null, kind === 'legacy' ? 'full' : e.payload ?? 'thin', e.filter ? JSON.stringify(e.filter) : null);
    const id = Number(res.lastInsertRowid);
    run(db, 'UPDATE webhook_endpoints SET secret = ? WHERE id = ?', sealStored(config, secretAad(id), secret), id);
    return { id, secret };
  });
}

// Asking again for a Twist subscription someone already has turns it back on and moves it to the credential
// used now, rather than adding another.
export function renewTwistHook(db: DB, e: NewEndpoint): number | null {
  const t = wallClock();
  return one<{ id: number }>(db,
    `UPDATE webhook_endpoints SET credential_id = ?, scopes = ?, channel_ids = ?, status = 'enabled', disabled_reason = NULL, failing_since = NULL, updated_at = ?
     WHERE kind = 'twist' AND workspace_id = ? AND owner_user_id = ? AND url = ? AND types = ? AND filter = ? RETURNING id`,
    e.credentialId ?? null, e.reach.scopes.join(' '), e.reach.channelIds ? JSON.stringify(e.reach.channelIds) : null, t,
    e.workspaceId, e.ownerUserId, e.url, JSON.stringify(e.types), JSON.stringify(e.filter))?.id ?? null;
}

// The old secret keeps signing, second in the header, for 24 hours.
export function rotateEndpointSecret(db: DB, config: KeyConfig, id: number, at = wallClock()): string {
  return tx(db, () => {
    const ep = one<EndpointRow>(db, 'SELECT * FROM webhook_endpoints WHERE id = ?', id);
    if (!ep) throw new Error(`No webhook endpoint ${id}`);
    const current = openStored(config, secretAad(id), ep.secret);
    if (current === null) throw new Error("The endpoint secret can't be decrypted with HIDOKI_SECRET_KEY");
    const secret = newWebhookSecret();
    run(db,
      'UPDATE webhook_endpoints SET secret = ?, previous_secret = ?, previous_secret_expires_at = ?, updated_at = ? WHERE id = ?',
      sealStored(config, secretAad(id), secret), sealStored(config, previousAad(id), current), at + ROTATION_OVERLAP_SEC, at, id);
    return secret;
  });
}

function signingSecrets(config: KeyConfig, ep: EndpointRow, at: number): string[] {
  const current = openStored(config, secretAad(ep.id), ep.secret);
  if (current === null) return [];
  const prev = ep.previous_secret && (ep.previous_secret_expires_at ?? 0) > at ? openStored(config, previousAad(ep.id), ep.previous_secret) : null;
  return prev ? [current, prev] : [current];
}

// Idempotent: UNIQUE (endpoint_id, event_id) makes a second enqueue of the same pair a no-op.
export function enqueueDelivery(db: DB, endpointId: number, eventId: string, at = wallClock()): boolean {
  const ev = one<{ type: string }>(db, 'SELECT type FROM events WHERE id = ?', eventId);
  if (!ev) return false;
  return Number(run(db,
    `INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (endpoint_id, event_id) DO NOTHING`, endpointId, eventId, ev.type, at, at, at).changes) > 0;
}

// A test ping isn't in the event log; its thin body travels with the delivery row.
export function enqueuePing(db: DB, ep: Pick<EndpointRow, 'id' | 'workspace_id'>, at = wallClock()): { deliveryId: number; eventId: string } {
  const eventId = `evt_${randomBytes(12).toString('base64url')}`;
  const payload = JSON.stringify({ id: eventId, type: 'webhook.test', createdAt: at, workspaceId: ep.workspace_id, data: { endpointId: ep.id } });
  const res = run(db,
    `INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, payload, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, 'webhook.test', ?, ?, ?, ?)`, ep.id, eventId, payload, at, at, at);
  return { deliveryId: Number(res.lastInsertRowid), eventId };
}

// Ids only: the receiver fetches the object with its own credential and scopes.
export function thinBody(row: EventRow): string {
  const data: Record<string, unknown> = {};
  if (row.object_type && row.object_id != null) data.object = { object: row.object_type, id: row.object_id, version: row.object_version };
  if (row.channel_id != null) data.channelId = row.channel_id;
  if (row.thread_id != null) data.threadId = row.thread_id;
  if (row.conversation_id != null) data.conversationId = row.conversation_id;
  return JSON.stringify({ id: row.id, type: row.type, createdAt: row.created_at, workspaceId: row.workspace_id, data });
}

// Whom the endpoint's reach is also capped by: the minter of the agent key that created it, or the
// person who set it up for someone else (an agent) from a session or a personal token.
function endpointMinter(db: DB, ep: EndpointRow): number | null {
  const cred = ep.credential_id == null ? undefined
    : one<{ kind: string; created_by: number | null }>(db, 'SELECT kind, created_by FROM credentials WHERE id = ?', ep.credential_id);
  if (cred?.kind === 'agk') return cred.created_by;
  return ep.created_by != null && ep.created_by !== ep.owner_user_id ? ep.created_by : null;
}

// Whether the credential that created an endpoint, or a rotation of it, still works.
export function creatorState(db: DB, credentialId: number, at = wallClock()): 'ok' | 'revoked' | 'expired' {
  const rows = all<{ revoked_at: number | null; expires_at: number | null; legacy: number }>(db,
    `SELECT c.revoked_at, c.expires_at, c.legacy FROM credentials c JOIN users u ON u.id = c.user_id AND u.removed = 0
     WHERE coalesce(c.family_id, c.id) = (SELECT coalesce(family_id, id) FROM credentials WHERE id = ?)`, credentialId);
  const unrevoked = rows.filter((r) => r.revoked_at == null);
  if (unrevoked.some((r) => (r.expires_at == null || r.expires_at > at) && !(r.legacy === 1 && legacyRetired(db, at)))) return 'ok';
  return unrevoked.length ? 'expired' : 'revoked';
}

// Disables the enabled endpoints whose creating credential (and every rotation of it) has ended.
// Revocation paths call this in their transaction, so the endpoints stop with the credentials.
export function stopEndpointsOfCredentials(db: DB, ids: readonly number[], at = wallClock()): void {
  if (!ids.length) return;
  const eps = all<{ id: number; credential_id: number }>(db,
    `SELECT DISTINCT e.id, e.credential_id FROM webhook_endpoints e
     JOIN credentials c ON c.id = e.credential_id
     JOIN credentials r ON coalesce(r.family_id, r.id) = coalesce(c.family_id, c.id)
     WHERE e.status = 'enabled' AND r.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  for (const ep of eps) {
    const state = creatorState(db, ep.credential_id, at);
    if (state !== 'ok') disableEndpoint(db, ep.id, `credential_${state}`, at);
  }
}

// Disables enabled endpoints matching a fixed condition (member removal, password reset).
export function disableEndpointsWhere(db: DB, where: string, params: readonly (number | string)[], reason: string, at = wallClock()): number {
  const ids = all<{ id: number }>(db, `SELECT id FROM webhook_endpoints WHERE status = 'enabled' AND (${where})`, ...params).map((r) => r.id);
  for (const id of ids) disableEndpoint(db, id, reason, at);
  return ids.length;
}

// The stored reach, through the same Viewer and credentialAllows the event streams use, so the
// owner's live access narrows it further at every attempt, and so does its minter's (as for an
// agent key). Null when the minter has left the workspace.
function ownerViewer(db: DB, ep: EndpointRow): Viewer | null {
  const channelIds = ep.channel_ids === null ? null : (JSON.parse(ep.channel_ids) as number[]).filter((n) => Number.isSafeInteger(n));
  const credential: Credential = {
    id: null, kind: 'agk', userId: ep.owner_user_id, workspaceId: ep.workspace_id, clientId: null, grantId: null,
    scopes: ep.scopes.split(' ').filter((s) => READ_SCOPES.includes(s)), channelIds, resources: ['api'], legacy: false,
    apiVersion: ep.api_version, tokenHash: '',
  };
  const narrowed = narrowToMinter(db, credential, endpointMinter(db, ep));
  return narrowed && new Viewer(db, { userId: ep.owner_user_id, credential: narrowed, workspaceId: ep.workspace_id });
}

// Extension points: P6 adds a paused-agent check; a disabled endpoint's owner gets notified.
export type EndpointCheck = (db: DB, ep: EndpointRow) => boolean;
const endpointChecks: EndpointCheck[] = [];
export function addEndpointCheck(fn: EndpointCheck): void {
  endpointChecks.push(fn);
}
export type DisabledListener = (db: DB, ep: EndpointRow, reason: string) => void;
const disabledListeners: DisabledListener[] = [];
export function onEndpointDisabled(fn: DisabledListener): void {
  disabledListeners.push(fn);
}

function disableEndpoint(db: DB, id: number, reason: string, at: number): void {
  const changed = Number(run(db, "UPDATE webhook_endpoints SET status = 'disabled', disabled_reason = ?, updated_at = ? WHERE id = ? AND status = 'enabled'",
    reason, at, id).changes);
  const ep = changed ? one<EndpointRow>(db, 'SELECT * FROM webhook_endpoints WHERE id = ?', id) : undefined;
  if (!ep) return;
  console.warn(`webhook endpoint ${id} disabled: ${reason}`);
  for (const fn of disabledListeners) {
    try {
      fn(db, ep, reason);
    } catch (err) {
      console.error('webhook disabled listener failed', err);
    }
  }
}

// Full payloads: the object's REST shape, read at delivery, for the object types that have one.
// app.ts wires them in, so this module doesn't import the routes.
// A projector also says where the object is now, so content only goes out from where the event was
// authorized.
export type Projection = { data: Record<string, unknown>; channelId: number | null; conversationId: number | null };
export type PayloadProjector = (db: DB, id: number) => Projection | undefined;
const projectors = new Map<string, PayloadProjector>();
export function addPayloadProjector(objectType: string, fn: PayloadProjector): void {
  projectors.set(objectType, fn);
}
// The object as it is now, but only while it still sits in the event's channel or conversation: the
// grant and the owner's access were checked there, so a post that has moved since (to an ungranted
// or private channel) keeps its content home, on a retry or a redelivery too.
function projected(db: DB, row: EventRow): Record<string, unknown> | 'moved' | undefined {
  const p = row.object_type && row.object_id != null ? projectors.get(row.object_type)?.(db, row.object_id) : undefined;
  if (!p) return undefined;
  return p.channelId === row.channel_id && p.conversationId === row.conversation_id ? p.data : 'moved';
}

// The thin envelope with data.object replaced by the object itself while it still exists.
function fullBody(db: DB, row: EventRow): string {
  const body = JSON.parse(thinBody(row)) as { data: Record<string, unknown> };
  const object = projected(db, row);
  if (object && object !== 'moved') body.data.object = { object: row.object_type, ...object };
  return JSON.stringify(body);
}

export const LEGACY_TYPES: ReadonlySet<string> = new Set(['thread.created', 'comment.created', 'message.created']);

// The post legacy and Twist webhooks send. System rows never go out, and nothing goes for an object
// deleted before the attempt.
function postOf(db: DB, row: EventRow): { data: Record<string, unknown> } | { drop: string } {
  const data = projected(db, row);
  if (!data) return { drop: 'object_gone' };
  if (data === 'moved') return { drop: 'object_moved' };
  if (data.systemMessage) return { drop: 'system_row' };
  return { data };
}

const idList = (raw: string | null) => (raw === null ? [] : (JSON.parse(raw) as number[]).filter((n) => Number.isSafeInteger(n)));

// A workspace endpoint delivers from the channels and conversations it was granted, plus
// workspace-wide events; a legacy one from what its admin can see, as outgoing webhooks always did.
// Either way the admin who made it must still be an admin who can see the event, and copies
// addressed to single people never go out.
// A credential limited to channels doesn't see workspace-wide events on its own stream, so neither
// does a workspace endpoint it created. Only an explicit list is stored; a minter's narrowing isn't.
const fencedCreator = (db: DB, ep: EndpointRow) => ep.credential_id != null
  && one<{ channel_ids: string | null }>(db, 'SELECT channel_ids FROM credentials WHERE id = ?', ep.credential_id)?.channel_ids != null;

function grantAllows(db: DB, ep: EndpointRow, row: EventRow): boolean {
  if (!isAdmin(db, ep.workspace_id, ep.owner_user_id)) return false;
  const audience = jsonParse<Audience>(row.audience, {});
  if (audience.channel == null && audience.conversation == null && audience.workspace == null) return false;
  if (ep.kind === 'workspace') {
    const granted = row.channel_id != null ? idList(ep.channel_ids).includes(row.channel_id)
      : row.conversation_id != null ? idList(ep.conversation_ids).includes(row.conversation_id)
      : audience.workspace != null && !fencedCreator(db, ep);
    if (!granted) return false;
  } else if (!LEGACY_TYPES.has(row.type) || audience.workspace != null) {
    return false;
  }
  return !!ownerViewer(db, { ...ep, channel_ids: null })?.allows(row);
}

// Queues one more attempt of a finished delivery, now, under the same webhook-id so the receiver
// can dedupe it. It's a single attempt: a failure doesn't start the retry schedule again. A
// delivery still pending is already on its way, so asking again changes nothing.
export function redeliver(db: DB, id: number, at = wallClock()): DeliveryRow | undefined {
  return tx(db, () => {
    run(db,
      `UPDATE webhook_deliveries SET status = 'pending', manual = 1, next_attempt_at = ?, lease_until = NULL, lease_owner = NULL, updated_at = ?
       WHERE id = ? AND status != 'pending'`, at, at, id);
    return one<DeliveryRow>(db, 'SELECT * FROM webhook_deliveries WHERE id = ?', id);
  });
}

// Removes an endpoint, its delivery log, and the outgoing webhook it was moved from.
export function deleteEndpoint(db: DB, id: number): void {
  tx(db, () => {
    run(db, 'DELETE FROM outgoing_webhooks WHERE migrated_to = ?', id);
    run(db, 'DELETE FROM webhook_endpoints WHERE id = ?', id);
  });
}

type OutgoingRow = { id: number; workspace_id: number; target_url: string; events: string; secret: string; created_by: number; created_at: number; active: number };

// Moves legacy outgoing webhooks onto durable delivery as 'legacy' endpoints, once each, keeping
// the URL, events and secret, so receivers get the same body and signature. It runs at startup,
// where the secret key is at hand to reseal the secret, and for each hook the legacy API creates.
export function adoptLegacyWebhooks(db: DB, config: KeyConfig, onlyId?: number): number {
  const rows = all<OutgoingRow>(db,
    'SELECT * FROM outgoing_webhooks WHERE migrated_to IS NULL AND created_by IN (SELECT id FROM users) AND (? IS NULL OR id = ?) ORDER BY id',
    onlyId ?? null, onlyId ?? null);
  let moved = 0;
  for (const h of rows) {
    const secret = openStored(config, webhookSecretAad(h.id), h.secret);
    if (secret === null) {
      console.warn(`outgoing webhook ${h.id} not moved: its secret can't be decrypted with HIDOKI_SECRET_KEY`);
      continue;
    }
    const types = jsonParse<string[]>(h.events, []).filter((t) => LEGACY_TYPES.has(t));
    tx(db, () => {
      const ep = insertEndpoint(db, config, {
        workspaceId: h.workspace_id, ownerUserId: h.created_by, url: h.target_url, types, createdBy: h.created_by, apiVersion: LEGACY_VERSION,
        reach: { scopes: scopesFor(types), channelIds: null }, kind: 'legacy', secret,
      });
      run(db, 'UPDATE webhook_endpoints SET created_at = ?, status = ?, disabled_reason = ? WHERE id = ?',
        h.created_at, h.active ? 'enabled' : 'disabled', h.active ? null : 'inactive', ep.id);
      run(db, 'UPDATE outgoing_webhooks SET migrated_to = ? WHERE id = ?', ep.id, h.id);
    });
    moved++;
  }
  return moved;
}

export function assertOutsideTransaction(db: DB): void {
  if (db.isTransaction) throw new Error('A webhook send must never run inside a transaction');
}

const httpSend: Sender = ({ url, pin, body, headers, timeoutMs }) => postPinned(url, pin, body, headers, timeoutMs);

export function retryAfterSec(value: string | undefined, at: number): number | null {
  if (!value) return null;
  const s = value.trim();
  const secs = /^\d+$/.test(s) ? Number(s) : Math.ceil(Date.parse(s) / 1000) - at;
  return Number.isFinite(secs) ? Math.min(Math.max(secs, 0), MAX_RETRY_AFTER_SEC) : null;
}

export type WorkerOptions = Network & {
  send?: Sender;
  now?: () => number;
  owner?: string;
  timeoutMs?: number;
  random?: () => number;
};

export type WebhookWorker = ReturnType<typeof createWebhookWorker>;

const workers = new WeakMap<DB, WebhookWorker>();

// Asks a running worker to look for due deliveries now, rather than at its next interval.
export function kickWebhooks(db: DB): void {
  workers.get(db)?.kick();
}

export function createWebhookWorker(deps: { db: DB; config: WebhookConfig }, opts: WorkerOptions = {}) {
  const { db, config } = deps;
  const clock = opts.now ?? wallClock;
  const owner = opts.owner ?? `wkr_${randomBytes(6).toString('base64url')}`;
  const send = opts.send ?? httpSend;
  const random = opts.random ?? Math.random;
  const timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  const network = () => {
    const n = networks.get(db) ?? {};
    return { lookup: opts.lookup ?? n.lookup ?? systemLookup, allowPrivate: opts.allowPrivateNetwork ?? n.allowPrivateNetwork ?? false };
  };
  let pruned = 0;

  // One conditional UPDATE: a row is claimed by whoever's statement runs first, and a lease that
  // expired (its worker died mid-send) is fair game again.
  const claim = (at: number) => all<DeliveryRow>(db,
    `UPDATE webhook_deliveries SET lease_until = ?, lease_owner = ?, updated_at = ?
     WHERE id IN (SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ?
       AND (lease_until IS NULL OR lease_until < ?) ORDER BY next_attempt_at, id LIMIT ?)
     RETURNING *`, at + LEASE_SEC, owner, at, at, at, CLAIM_BATCH);

  // Only the lease holder records an outcome, so a worker that lost its lease can't overwrite.
  const settle = (d: DeliveryRow, at: number, f: { status: DeliveryRow['status']; attempt: number; next?: number; code?: number | null; error?: string | null }) =>
    Number(run(db,
      `UPDATE webhook_deliveries SET status = ?, attempt = ?, next_attempt_at = ?, last_status = ?, last_error = ?, lease_until = NULL,
         lease_owner = NULL, manual = ?, updated_at = ? WHERE id = ? AND lease_owner = ?`,
      f.status, f.attempt, f.next ?? d.next_attempt_at, f.code === undefined ? d.last_status : f.code, f.error ?? null,
      f.status === 'pending' ? d.manual : 0, at, d.id, owner).changes) > 0;

  const drop = (d: DeliveryRow, at: number, reason: string) => {
    if (settle(d, at, { status: 'dropped', attempt: d.attempt, error: reason }) && reason === 'unauthorized') {
      console.warn(`webhook delivery ${d.id} dropped: the endpoint owner can no longer see event ${d.event_id}`);
    }
  };

  const failed = (d: DeliveryRow, ep: EndpointRow, at: number, code: number | null, error: string, retryAfter: number | null = null) =>
    tx(db, () => {
      const attempt = d.attempt + 1;
      const base = d.manual ? undefined : RETRY_SCHEDULE_SEC[attempt];
      const next = base === undefined ? undefined : at + Math.max(Math.round(base * (0.9 + 0.2 * random())), retryAfter ?? 0);
      if (!settle(d, at, { status: next === undefined ? 'failed' : 'pending', attempt, next, code, error })) return;
      run(db, 'UPDATE webhook_endpoints SET failing_since = coalesce(failing_since, ?) WHERE id = ?', at, ep.id);
      const since = one<{ s: number }>(db, 'SELECT failing_since AS s FROM webhook_endpoints WHERE id = ?', ep.id)?.s ?? at;
      if (at - since >= DISABLE_AFTER_SEC) disableEndpoint(db, ep.id, 'failing', at);
    });

  const endpointOf = (d: DeliveryRow) => one<EndpointRow>(db, 'SELECT * FROM webhook_endpoints WHERE id = ?', d.endpoint_id);

  // One person's Twist subscriptions to one address can overlap, say on a workspace and on a channel in it.
  // The oldest that may send an event does, since a Twist receiver has nothing to tell a repeat by.
  const sentByAnother = (d: DeliveryRow, ep: EndpointRow): boolean => all<DeliveryRow>(db,
    `SELECT d.* FROM webhook_endpoints e JOIN webhook_deliveries d ON d.endpoint_id = e.id AND d.event_id = ?
     WHERE e.kind = 'twist' AND e.workspace_id = ? AND e.owner_user_id = ? AND e.url = ? AND e.id < ? AND d.status != 'dropped' ORDER BY e.id`,
    d.event_id, ep.workspace_id, ep.owner_user_id, ep.url, ep.id).some((other) => 'body' in authorize(other, endpointOf(other)));

  // Enabled, its owner still a member, every added check passing, and the owner able to see the
  // event now. Returns the body to send, or the reason to drop.
  function authorize(d: DeliveryRow, ep: EndpointRow | undefined): { body: string } | { drop: string } {
    if (!ep || ep.status !== 'enabled') return { drop: 'endpoint_disabled' };
    if (workspaceRole(db, ep.workspace_id, ep.owner_user_id) === null) return { drop: 'unauthorized' };
    if (!endpointChecks.every((check) => check(db, ep))) return { drop: 'unauthorized' };
    if (ep.credential_id != null) {
      const state = creatorState(db, ep.credential_id, clock());
      if (state !== 'ok') {
        tx(db, () => disableEndpoint(db, ep.id, `credential_${state}`, clock()));
        return { drop: 'endpoint_disabled' };
      }
    }
    if (d.payload !== null) return { body: d.payload };
    const row = one<EventRow>(db, 'SELECT * FROM events WHERE id = ?', d.event_id);
    if (!row) return { drop: 'event_gone' };
    const allowed = ep.kind === 'owned' || ep.kind === 'twist' ? !!ownerViewer(db, ep)?.allows(row) : grantAllows(db, ep, row);
    if (!allowed) return { drop: 'unauthorized' };
    if (ep.kind === 'legacy' || ep.kind === 'twist') {
      const post = postOf(db, row);
      if ('drop' in post) return post;
      if (ep.kind === 'legacy') return { body: JSON.stringify({ event: row.type, workspaceId: row.workspace_id, data: post.data }) };
      const shown = blockView(db, ep.owner_user_id, row.type, post.data);
      if (shown === DROP) return { drop: 'unauthorized' };
      if (sentByAnother(d, ep)) return { drop: 'duplicate' };
      return { body: JSON.stringify(twistHookBody(config.publicUrl, row.type, shown as Record<string, unknown>)) };
    }
    return { body: ep.payload === 'full' ? fullBody(db, row) : thinBody(row) };
  }

  async function attempt(d: DeliveryRow, at: number): Promise<void> {
    const first = endpointOf(d);
    if (!first || first.status !== 'enabled') return drop(d, at, 'endpoint_disabled');
    const { lookup, allowPrivate } = network();
    let url: URL;
    let pin: Addr;
    try {
      url = checkOutboundUrl(first.url, { allowHttp: config.allowHttpWebhooks, allowPrivate });
      pin = await resolvePinned(url, lookup, allowPrivate);
    } catch (err) {
      return failed(d, first, at, null, err instanceof Error ? err.message : String(err));
    }
    // Reauthorized after the DNS wait, right before the send: access may have changed meanwhile.
    const ep = endpointOf(d);
    const verdict = authorize(d, ep);
    if ('drop' in verdict) return drop(d, at, verdict.drop);
    const secrets = signingSecrets(config, ep!, at);
    if (!secrets.length) return failed(d, ep!, at, null, "The endpoint secret can't be decrypted with HIDOKI_SECRET_KEY");
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': `${BRAND.slug}-webhook`,
      'webhook-id': d.event_id,
      'webhook-timestamp': String(at),
      'webhook-signature': secrets.map((s) => signStandard(s, d.event_id, at, verdict.body)).join(' '),
    };
    if (ep!.kind === 'legacy') {
      // The headers outgoing webhooks always sent, the pre-rename names included.
      const signature = signBody(secrets[0]!, verdict.body);
      headers[`x-${BRAND.slug}-event`] = d.event_type;
      headers[`x-${BRAND.slug}-signature`] = signature;
      headers[LEGACY_WEBHOOK_EVENT_HEADER] = d.event_type;
      headers[LEGACY_WEBHOOK_SIGNATURE_HEADER] = signature;
    }
    assertOutsideTransaction(db);
    let res: SendResult;
    try {
      res = await send({ url, pin, body: verdict.body, headers, timeoutMs });
    } catch (err) {
      return failed(d, ep!, at, null, err instanceof Error ? err.message : String(err));
    }
    const done = clock();
    if (res.status >= 200 && res.status < 300) {
      tx(db, () => {
        if (settle(d, done, { status: 'delivered', attempt: d.attempt + 1, code: res.status })) {
          run(db, 'UPDATE webhook_endpoints SET failing_since = NULL WHERE id = ?', ep!.id);
        }
      });
    } else if (res.status === 410) {
      tx(db, () => {
        if (settle(d, done, { status: 'failed', attempt: d.attempt + 1, code: 410, error: 'gone' })) disableEndpoint(db, ep!.id, 'gone', done);
      });
    } else {
      const wait = res.status === 429 || res.status === 503 ? retryAfterSec(res.headers['retry-after'], done) : null;
      failed(d, ep!, done, res.status, `HTTP ${res.status}`, wait);
    }
  }

  function prune(at: number): void {
    if (at - pruned < PRUNE_EVERY_SEC) return;
    pruned = at;
    run(db, `DELETE FROM webhook_deliveries WHERE id IN (SELECT id FROM webhook_deliveries WHERE status != 'pending' AND updated_at < ? LIMIT ?)`,
      at - FINISHED_RETENTION_SEC, PRUNE_CHUNK);
  }

  // Claims what's due and attempts each; resolves with how many rows it claimed.
  async function tick(): Promise<number> {
    const at = clock();
    const rows = claim(at);
    await Promise.all(rows.map((d) => attempt(d, at)));
    prune(at);
    return rows.length;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let unlisten: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  function kick(): void {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      try {
        do {
          again = false;
          if ((await tick()) === CLAIM_BATCH) again = true;
        } while (again);
      } catch (err) {
        console.error('webhook worker failed', err);
      } finally {
        running = null;
      }
    })();
  }

  const worker = {
    owner,
    tick,
    kick,
    start(everyMs = 5000): void {
      if (timer) return;
      workers.set(db, worker);
      unlisten = eventLogFor(db).addListener(() => kick());
      timer = setInterval(kick, everyMs);
      timer.unref();
      kick();
    },
    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = null;
      unlisten?.();
      unlisten = null;
      if (workers.get(db) === worker) workers.delete(db);
      await running;
    },
  };
  return worker;
}
