import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import type { Config } from '../config.ts';
import { all, committed, getSetting, run, setSetting, type DB } from '../db/db.ts';
import type { Hub } from '../realtime/hub.ts';
import { openStored, sealStored, VAPID_AAD } from './stored-secrets.ts';

// category and actions let a notification carry buttons. The Apple apps register each category
// (its id and its actions' ids) themselves and read approval from userInfo; the web service worker
// shows actions as given. A button's id is what comes back when it's pressed.
export type PushAction = { id: string; title: string; destructive?: boolean; foreground?: boolean };
export type PushPayload = {
  title: string; body: string; url: string; tag: string;
  category?: string; actions?: PushAction[];
  approval?: { id: number; workspaceId: number; commandHash: string; highImpact: boolean; oneTapToken?: string };
};

type SubscriptionRow = { id: number; user_id: number; kind: 'webpush' | 'relay'; endpoint: string; keys: string; platform: string | null };

const PUSH_TIMEOUT_MS = 10_000;

const PUSH_SERVICE_DOMAINS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

export function isPushServiceEndpoint(raw: string | URL): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

export function vapidKeys(db: DB, config: Config): { publicKey: string; privateKey: string } {
  if (config.vapidPublicKey && config.vapidPrivateKey) return { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey };
  const publicKey = getSetting(db, 'vapid_public_key');
  const stored = getSetting(db, 'vapid_private_key');
  const privateKey = openStored(config, VAPID_AAD, stored);
  if (publicKey && privateKey) return { publicKey, privateKey };
  if (stored !== null && privateKey === null) throw new Error("The saved VAPID key can't be decrypted with HIDOKI_SECRET_KEY");
  const keys = generateVAPIDKeys();
  setSetting(db, 'vapid_public_key', keys.publicKey);
  setSetting(db, 'vapid_private_key', sealStored(config, VAPID_AAD, keys.privateKey));
  return keys;
}

function vapidSubject(config: Config): string {
  return config.publicUrl.startsWith('https:') ? config.publicUrl : `mailto:${config.mailFrom}`;
}

async function post(url: string, headers: Record<string, string>, body: string | Buffer): Promise<number> {
  const res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
  await res.arrayBuffer().catch(() => {});
  return res.status;
}

async function sendWebPush(db: DB, config: Config, sub: SubscriptionRow, payload: PushPayload): Promise<number> {
  const keys = JSON.parse(sub.keys) as { p256dh: string; auth: string };
  const vapid = vapidKeys(db, config);
  const req = generateRequestDetails({ endpoint: sub.endpoint, keys }, JSON.stringify(payload), {
    TTL: 24 * 60 * 60,
    topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined,
    vapidDetails: { subject: vapidSubject(config), publicKey: vapid.publicKey, privateKey: vapid.privateKey },
  });
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = String(v);
  return post(req.endpoint, headers, req.body as Buffer);
}

async function sendRelay(config: Config, sub: SubscriptionRow, payload: PushPayload): Promise<number | null> {
  if (!config.pushRelayUrl) return null;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.pushRelayKey) headers.authorization = `Bearer ${config.pushRelayKey}`;
  const { environment } = JSON.parse(sub.keys) as { environment?: string };
  return post(config.pushRelayUrl, headers, JSON.stringify({ platform: sub.platform, token: sub.endpoint, ...payload, ...(environment ? { environment } : {}) }));
}

// The realtime copy of a notification, for the native shells (NATIVE-BRIDGE.md): the recipients'
// own sockets only, once the write has committed. It's ephemeral, so a reconnect never replays it.
export async function publishNotification(deps: { db: DB; hub: Hub }, workspaceId: number, userIds: number[], payload: PushPayload): Promise<void> {
  if (userIds.length === 0) return;
  if (deps.db.isTransaction && !(await committed(deps.db))) return;
  if (!deps.db.isOpen) return;
  // A failed realtime copy never holds back the device push that callers send after it.
  try {
    deps.hub.publish(userIds, { type: 'notification', workspaceId, data: payload });
  } catch (err) {
    console.error('realtime notification failed', err);
  }
}

export async function deliverPush(
  deps: { db: DB; config: Config },
  userIds: number[],
  payload: PushPayload,
  opts: { allowEndpoint?: (endpoint: string) => boolean; isOnline?: (userId: number) => boolean } = {},
): Promise<{ sent: number; dropped: number; failed: number }> {
  const allowEndpoint = opts.allowEndpoint ?? isPushServiceEndpoint;
  const { db, config } = deps;
  const result = { sent: 0, dropped: 0, failed: 0 };
  if (userIds.length === 0) return result;
  if (db.isTransaction && !(await committed(db))) return result;
  const subs = all<SubscriptionRow>(db,
    `SELECT id, user_id, kind, endpoint, keys, platform FROM push_subscriptions
     WHERE user_id IN (SELECT value FROM json_each(?))`, JSON.stringify(userIds));
  await Promise.all(subs.map(async (sub) => {
    // A connected Mac app shows the realtime copy itself, so its APNs push would show the same thing twice.
    if (sub.kind === 'relay' && sub.platform === 'macos' && opts.isOnline?.(sub.user_id)) return;
    try {
      if (sub.kind === 'webpush' && !allowEndpoint(sub.endpoint)) {
        run(db, 'DELETE FROM push_subscriptions WHERE id = ?', sub.id);
        result.dropped++;
        return;
      }
      const status = sub.kind === 'webpush' ? await sendWebPush(db, config, sub, payload) : await sendRelay(config, sub, payload);
      if (status === null) return;
      if (status === 404 || status === 410) {
        run(db, 'DELETE FROM push_subscriptions WHERE id = ?', sub.id);
        result.dropped++;
      } else if (status >= 200 && status < 300) {
        result.sent++;
      } else {
        result.failed++;
      }
    } catch {
      result.failed++;
    }
  }));
  return result;
}
