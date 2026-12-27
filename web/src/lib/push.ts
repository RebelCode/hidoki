import { api, ApiError } from '../api/client.ts';
import type { Id } from '../api/types.ts';
import { BRAND } from '../brand.ts';
import { nativeHas } from './native.ts';
import { t } from '../i18n/index.ts';

const keyFor = (userId: Id) => BRAND.slug + '.push.' + userId;
let currentUser: Id | null = null;

export function urlBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const padded = (b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export type PushStatus = 'unsupported' | 'insecure' | 'denied' | 'off' | 'on';

// A native shell shows notifications itself, so the same one never also arrives as Web Push.
export function pushSupported(): boolean {
  if (nativeHas('notify')) return false;
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.getRegistration();
  if (reg) return reg;
  await navigator.serviceWorker.register('/sw.js');
  return navigator.serviceWorker.ready;
}

function subscriptionJson(sub: PushSubscription) {
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  return { endpoint: json.endpoint, keys: json.keys };
}

export async function pushStatus(userId: Id): Promise<PushStatus> {
  if (!window.isSecureContext) return 'insecure';
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  return sub && localStorage.getItem(keyFor(userId)) ? 'on' : 'off';
}

export async function enablePush(userId: Id): Promise<PushStatus> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';
  const reg = await registration();
  const key = await api.vapidPublicKey();
  const existing = await reg.pushManager.getSubscription();
  if (existing) await existing.unsubscribe();
  const sub = await Promise.race([
    reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(t('lib.push.serviceNoResponse'))), 15_000)),
  ]);
  const saved = await api.subscribePush(subscriptionJson(sub));
  localStorage.setItem(keyFor(userId), String(saved.id));
  currentUser = userId;
  return 'on';
}

export async function disablePush(userId: Id | null = currentUser): Promise<PushStatus> {
  const stored = userId === null ? null : localStorage.getItem(keyFor(userId));
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  let failure: unknown = null;
  if (stored) {
    try {
      await api.unsubscribePush(Number(stored));
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) failure = e;
    }
  }
  if (userId !== null) localStorage.removeItem(keyFor(userId));
  try {
    await sub?.unsubscribe();
  } catch (e) {
    failure ??= e;
  }
  if (failure) throw failure;
  return 'off';
}

export async function resyncPush(userId: Id): Promise<void> {
  currentUser = userId;
  if (!pushSupported() || !window.isSecureContext || Notification.permission !== 'granted') return;
  if (!localStorage.getItem(keyFor(userId))) return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) {
    localStorage.removeItem(keyFor(userId));
    return;
  }
  const saved = await api.subscribePush(subscriptionJson(sub));
  localStorage.setItem(keyFor(userId), String(saved.id));
}

export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
