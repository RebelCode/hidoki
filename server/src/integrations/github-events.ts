import { createHmac, timingSafeEqual } from 'node:crypto';
import { syntheticOperation } from '../api/boundary.ts';
import { hashToken } from '../auth/crypto.ts';
import { newRequestId } from '../auth/middleware.ts';
import { all, jsonParse, now, one, run, tx, type DB } from '../db/db.ts';
import type { ChannelRow, UserRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { createCommentRecord } from '../routes/comments.ts';
import { channelTarget, createThreadRecord, type ThreadRow } from '../routes/threads.ts';
import { registerSweep } from '../services/scheduler.ts';
import { addStoredSecretSource, openStored, sealStored, secretKeysFor } from '../services/stored-secrets.ts';
import { readActivity, repositoryOf, type Activity, type EventGroup, type Repository } from './github-activity.ts';
import { holdOf, personHold } from './wporg.ts';

// What happens in a GitHub repository, posted to a channel by the repository's webhook. Each pull
// request, issue and release is one thread, and what happens to it later is a comment there. As with
// WordPress.org plugins, a subscription posts as its own integration user while whoever set it up could
// post there. A delivery is recorded in the transaction that posts it, so sending it again never posts
// it twice and a crash never loses the record of one that was. GitHub signs only the body, so that is
// on record as well as the id: under another id it's still the same delivery.

export const MAX_PER_WORKSPACE = 50;
export const KEEP_DELIVERIES_SEC = 365 * 86_400;
export const AUTHOR_NAME = 'GitHub';

export type SubscriptionRow = {
  id: number; workspace_id: number; channel_id: number; repo: string; repo_id: number | null; repo_updated_at: number | null; events: string; token_hash: string; secret: string; secret_holder: number | null;
  user_id: number; created_by: number | null; paused: number; last_delivery_at: number | null; created_at: number; updated_at: number;
};
type ItemRow = { thread_id: number | null; last_run: number | null };

export const getSubscription = (db: DB, id: number) => one<SubscriptionRow>(db, 'SELECT * FROM github_subscriptions WHERE id = ?', id);
export const subscriptionByToken = (db: DB, token: string) => one<SubscriptionRow>(db, 'SELECT * FROM github_subscriptions WHERE token_hash = ?', hashToken(token));

// ---- The signing secret ----

const secretAad = (id: number) => `github_subscriptions:secret:${id}`;

addStoredSecretSource((db) => {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'github_subscriptions'")) return [];
  return all<{ id: number; secret: string }>(db, 'SELECT id, secret FROM github_subscriptions').map((s) => ({
    aad: secretAad(s.id), value: s.secret, save: (v: string) => run(db, 'UPDATE github_subscriptions SET secret = ? WHERE id = ?', v, s.id),
  }));
});

export function saveSecret(db: DB, id: number, secret: string, holder: number): void {
  run(db, 'UPDATE github_subscriptions SET secret = ?, secret_holder = ? WHERE id = ?', sealStored(secretKeysFor(db), secretAad(id), secret), holder, id);
}

const holderLeft = (db: DB, sub: SubscriptionRow) => personHold(db, sub.workspace_id, sub.channel_id, sub.secret_holder) !== null;

// Someone else's edit takes over vouching for the posts, and whoever has the secret still has it.
const holdNow = (deps: Pick<Deps, 'db' | 'billing'>, sub: SubscriptionRow) => holdOf(deps, sub) ?? (holderLeft(deps.db, sub) ? 'secret_holder_left' as const : null);

export function signedBy(db: DB, sub: SubscriptionRow, raw: Uint8Array, header: string | undefined): boolean {
  const secret = openStored(secretKeysFor(db), secretAad(sub.id), sub.secret);
  const given = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1];
  if (!secret || !given) return false;
  return timingSafeEqual(createHmac('sha256', secret).update(raw).digest(), Buffer.from(given, 'hex'));
}

// ---- Receiving ----

// digest is the SHA-256 of the body as it came.
export type Delivery = { id: string; digest: string; event: string; payload: unknown };
export type Outcome = 'connected' | 'posted' | 'ignored' | 'duplicate' | 'paused' | 'on_hold' | 'wrong_repository';

export const dealtWith = (db: DB, sub: SubscriptionRow, digest: string) =>
  one(db, 'SELECT 1 FROM github_deliveries WHERE subscription_id = ? AND digest = ?', sub.id, digest) !== undefined;

// A signed delivery. Nothing in here waits, so two for the same item can't both start its thread.
export function receive(deps: Deps, sub: SubscriptionRow, d: Delivery): Outcome {
  const { db } = deps;
  const repo = repositoryOf(d.payload);
  if (!repo || (sub.repo_id === null ? repo.name.toLowerCase() !== sub.repo.toLowerCase() : repo.id !== sub.repo_id)) return 'wrong_repository';
  // Its signature no longer says it's from GitHub, so not even the repository's name is taken from it.
  if (holderLeft(db, sub)) return sub.paused ? 'paused' : 'on_hold';
  const name = heardFrom(db, sub, repo);
  if (d.event === 'ping') return 'connected';
  if (sub.paused) return 'paused';
  if (holdNow(deps, sub)) return 'on_hold';
  const activity = readActivity(d.event, d.payload, deps.config.publicUrl);
  if (!activity || !eventsOf(sub).includes(activity.group)) return 'ignored';
  if (one(db, 'SELECT 1 FROM github_deliveries WHERE subscription_id = ? AND (delivery = ? OR digest = ?)', sub.id, d.id, d.digest)) return 'duplicate';
  return post(deps, { ...sub, repo: name }, activity, d) ? 'posted' : 'ignored';
}

// The name the repository has now. GitHub sends an old delivery again as it was, so the name is taken
// only from one at least as new as the last it was taken from.
function heardFrom(db: DB, sub: SubscriptionRow, repo: Repository): string {
  // A date in the future would keep every later name out.
  const at = repo.updatedAt === null ? null : Math.min(repo.updatedAt, now());
  const current = sub.repo_updated_at === null || (at !== null && at >= sub.repo_updated_at);
  const name = current ? repo.name : sub.repo;
  tx(db, () => {
    // Issues filed from a thread are on record under the name the repository had then.
    if (name !== sub.repo) {
      run(db,
        `INSERT OR IGNORE INTO github_items (subscription_id, item, thread_id)
         SELECT ?, '#' || l.number, l.thread_id FROM github_issue_links l JOIN threads t ON t.id = l.thread_id
         WHERE l.workspace_id = ? AND l.repo = ? COLLATE NOCASE AND t.channel_id = ? AND t.deleted = 0 ORDER BY l.id`,
        sub.id, sub.workspace_id, sub.repo, sub.channel_id);
    }
    run(db, 'UPDATE github_subscriptions SET repo = ?, repo_id = ?, repo_updated_at = ?, last_delivery_at = ? WHERE id = ?',
      name, repo.id, current ? at : sub.repo_updated_at, now(), sub.id);
  });
  return name;
}

// The item's thread, unless someone deleted it or it's in another channel: its subscription may post
// only to its own.
function threadOf(db: DB, sub: SubscriptionRow, a: Activity, item: ItemRow | undefined): ThreadRow | undefined {
  const known = item?.thread_id == null ? undefined
    : one<ThreadRow>(db, 'SELECT * FROM threads WHERE id = ? AND channel_id = ? AND deleted = 0', item.thread_id, sub.channel_id);
  if (known || a.number === undefined) return known;
  return one<ThreadRow>(db,
    `SELECT t.* FROM github_issue_links l JOIN threads t ON t.id = l.thread_id
     WHERE l.workspace_id = ? AND l.number = ? AND l.repo = ? COLLATE NOCASE AND t.channel_id = ? AND t.deleted = 0 ORDER BY l.id LIMIT 1`,
    sub.workspace_id, a.number, sub.repo, sub.channel_id);
}

function post(deps: Deps, sub: SubscriptionRow, a: Activity, d: Delivery): boolean {
  const { db } = deps;
  const item = one<ItemRow>(db, 'SELECT thread_id, last_run FROM github_items WHERE subscription_id = ? AND item = ?', sub.id, a.item);
  // A slow run can end after a newer one, whose result still stands.
  const outdated = a.run !== undefined && item?.last_run != null && a.run <= item.last_run;
  const thread = threadOf(db, sub, a, item);
  const opens = !thread && a.first !== 'nothing';
  const update = thread || a.first === 'opening and update' ? a.update : null;
  const record = (threadId: number | null) => {
    run(db, 'INSERT INTO github_deliveries (subscription_id, delivery, digest, received_at) VALUES (?, ?, ?, ?)', sub.id, d.id, d.digest, now());
    if (outdated) return;
    run(db,
      `INSERT INTO github_items (subscription_id, item, thread_id, last_run) VALUES (?, ?, ?, ?)
       ON CONFLICT (subscription_id, item) DO UPDATE SET thread_id = excluded.thread_id, last_run = excluded.last_run`,
      sub.id, a.item, a.passed ? null : threadId, a.run ?? null);
  };
  if (outdated || (!opens && update === null)) {
    tx(db, () => record(thread?.id ?? null));
    return false;
  }
  const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', sub.channel_id)!;
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = ?', sub.user_id)!;
  const by = { creatorId: user.id, creatorName: user.name, mask: { name: user.name, avatarUrl: null }, actorId: null, preview: false };
  deps.boundary.mutate(
    { operation: syntheticOperation('postGithubEvent'), credential: null, user, target: channelTarget(channel), delegation: null, requestId: newRequestId() },
    () => {
      const on = thread ?? createThreadRecord(deps, { ...by, channel, title: a.title, content: a.opening });
      if (update !== null) createCommentRecord(deps, { ...by, thread: on, content: update });
      record(on.id);
      return on;
    },
  );
  return true;
}

registerSweep('github-events', (deps, at) => void run(deps.db, 'DELETE FROM github_deliveries WHERE received_at < ?', at - KEEP_DELIVERIES_SEC));

// ---- For the settings ----

export const eventsOf = (sub: SubscriptionRow) => jsonParse<EventGroup[]>(sub.events, []);

export function subscriptionJson(deps: Pick<Deps, 'db' | 'billing'>, sub: SubscriptionRow) {
  const hold = sub.paused ? null : holdNow(deps, sub);
  return {
    object: 'github_event_repo' as const,
    id: sub.id,
    workspaceId: sub.workspace_id,
    channelId: sub.channel_id,
    repo: sub.repo,
    url: `https://github.com/${sub.repo}`,
    events: eventsOf(sub),
    paused: sub.paused === 1,
    status: sub.paused ? 'paused' as const : hold ? 'on_hold' as const : sub.last_delivery_at === null ? 'waiting' as const : 'ok' as const,
    onHold: hold,
    lastDeliveryAt: sub.last_delivery_at,
    createdBy: sub.created_by,
    createdAt: sub.created_at,
  };
}
