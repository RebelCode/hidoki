import { api } from '../api/client.ts';

// The desktop and Android shells define window.hidokiNative before the app loads (the native
// bridge contract, NATIVE-BRIDGE.md). Whatever it holds or returns is untrusted, so every value is
// checked here, and a missing or malformed bridge means the app behaves as it does in a browser.

export type NativeCapability = 'notify' | 'badge' | 'push' | 'openExternal' | 'theme' | 'back' | 'haptics';
export type NativeThemeMode = 'system' | 'light' | 'dark';
export type NativeHapticKind = 'light' | 'success';
export type NativeNotification = { title: string; body: string; url: string; tag: string };
export type NativePushToken = { platform: 'android' | 'windows'; token: string };

export interface HidokiNative {
  platform: 'windows' | 'linux' | 'android' | 'macos';
  version: string;
  capabilities: string[];
  notify(n: NativeNotification): void;
  setBadge(count: number): void;
  openExternal(url: string): void;
  pushToken(): Promise<NativePushToken | null>;
  setTheme(mode: NativeThemeMode): void;
  backState(open: boolean): void;
  haptic(kind: NativeHapticKind): void;
}

export const NAVIGATE_EVENT = 'hidoki:navigate';
export const BACK_EVENT = 'hidoki:back';
export const LIMITS = { title: 200, body: 1000, tag: 200, url: 2048, token: 4096 } as const;

const PLATFORMS: ReadonlySet<string> = new Set(['windows', 'linux', 'android', 'macos']);
const METHOD = { notify: 'notify', badge: 'setBadge', push: 'pushToken', openExternal: 'openExternal', theme: 'setTheme', back: 'backState', haptics: 'haptic' } as const;
const HAPTIC_KINDS: ReadonlySet<string> = new Set(['light', 'success']);

type Bridge = { native: Record<string, unknown>; capabilities: Set<NativeCapability> };

function bridge(): Bridge | null {
  const value = (globalThis as { hidokiNative?: unknown }).hidokiNative;
  if (!value || typeof value !== 'object') return null;
  const native = value as Record<string, unknown>;
  if (typeof native.platform !== 'string' || !PLATFORMS.has(native.platform)) return null;
  if (typeof native.version !== 'string' || !Array.isArray(native.capabilities)) return null;
  const capabilities = new Set<NativeCapability>();
  for (const c of native.capabilities) {
    if (typeof c === 'string' && Object.hasOwn(METHOD, c) && typeof native[METHOD[c as NativeCapability]] === 'function') capabilities.add(c as NativeCapability);
  }
  return { native, capabilities };
}

export function nativeHas(capability: NativeCapability): boolean {
  return bridge()?.capabilities.has(capability) ?? false;
}

// A bridge call that throws is the shell's problem; it never breaks the app.
function call(capability: NativeCapability, ...args: unknown[]): unknown {
  const b = bridge();
  if (!b?.capabilities.has(capability)) return undefined;
  try {
    return (b.native[METHOD[capability]] as (...a: unknown[]) => unknown).apply(b.native, args);
  } catch {
    return undefined;
  }
}

const here = () => (globalThis as { location?: { origin: string } }).location?.origin ?? 'http://localhost';

// The in-app path of a URL or path, the way sw.js reads a push's url: only the path is kept, so
// it can never leave the app. Null for anything that isn't a usable string.
export function appPath(raw: unknown, origin = here()): string | null {
  if (typeof raw !== 'string' || raw.length > LIMITS.url) return null;
  try {
    const u = new URL(raw, origin);
    const path = u.pathname + u.search + u.hash;
    return path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') ? path : null;
  } catch {
    return null;
  }
}

// What a realtime notification event becomes for the shell: plain strings within the limits and
// a same-origin path, or null when the event isn't the shape the server sends.
export function toNativeNotification(data: unknown, origin = here()): NativeNotification | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (typeof d.title !== 'string' || typeof d.body !== 'string' || typeof d.tag !== 'string') return null;
  const url = appPath(d.url, origin);
  if (url === null) return null;
  return { title: d.title.slice(0, LIMITS.title), body: d.body.slice(0, LIMITS.body), url, tag: d.tag.slice(0, LIMITS.tag) };
}

export function nativeNotify(data: unknown): boolean {
  if (!nativeHas('notify')) return false;
  const n = toNativeNotification(data);
  if (!n) return false;
  call('notify', n);
  return true;
}

// Tells the Android shell whether the page has an overlay open, so its Back asks the page first.
export function nativeBackState(open: boolean): void {
  call('back', open === true);
}

// A short touch feedback in the Android shell. The shell follows the phone's Touch feedback setting.
export function nativeHaptic(kind: NativeHapticKind): void {
  if (!HAPTIC_KINDS.has(kind)) return;
  call('haptics', kind);
}

export function nativeSetBadge(count: number): void {
  if (!Number.isFinite(count)) return;
  call('badge', Math.max(0, Math.floor(count)));
}

// The page's appearance choice, so the shell's bars, edges and background match it. Only the
// three known modes are ever sent.
export function nativeSetTheme(mode: NativeThemeMode): void {
  if (mode !== 'system' && mode !== 'light' && mode !== 'dark') return;
  call('theme', mode);
}

// An http(s) link to another origin, or a mailto link; null for same-origin and everything else.
export function externalUrl(href: unknown, origin = here()): string | null {
  if (typeof href !== 'string' || href.length > LIMITS.url) return null;
  try {
    const u = new URL(href, origin);
    if (u.protocol === 'mailto:') return u.href;
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== origin) return u.href;
  } catch {
    // not a URL
  }
  return null;
}

export function nativeOpenExternal(href: unknown, origin = here()): boolean {
  if (!nativeHas('openExternal')) return false;
  const url = externalUrl(href, origin);
  if (!url) return false;
  call('openExternal', url);
  return true;
}

export function openLink(url: string, features = 'noopener,noreferrer'): void {
  if (!nativeOpenExternal(url)) window.open(url, '_blank', features);
}

// Runs on the document after React's own handlers, so a link the app already handled (an in-app
// route, the attachment viewer) is left alone.
export function interceptExternalLinks(target: Pick<Document, 'addEventListener' | 'removeEventListener'>): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null | undefined;
    if (a && nativeOpenExternal(a.href)) e.preventDefault();
  };
  target.addEventListener('click', onClick);
  return () => target.removeEventListener('click', onClick);
}

// The shell's navigate request (a notification click): routed in-app, and marked handled so the
// shell doesn't fall back to a full page load.
export function listenForNavigate(target: Pick<Window, 'addEventListener' | 'removeEventListener'>, navigate: (path: string) => void): () => void {
  const onNavigate = (e: Event) => {
    const path = appPath((e as CustomEvent<{ url?: unknown } | null>).detail?.url);
    if (!path) return;
    e.preventDefault();
    navigate(path);
  };
  target.addEventListener(NAVIGATE_EVENT, onNavigate);
  return () => target.removeEventListener(NAVIGATE_EVENT, onNavigate);
}

export async function nativePushToken(): Promise<NativePushToken | null> {
  if (!nativeHas('push')) return null;
  let r: unknown;
  try {
    r = await call('push');
  } catch {
    return null;
  }
  if (!r || typeof r !== 'object') return null;
  const { platform, token } = r as Record<string, unknown>;
  if ((platform !== 'android' && platform !== 'windows') || typeof token !== 'string' || !token || token.length > LIMITS.token) return null;
  return { platform, token };
}

export async function registerNativePush(register: (device: NativePushToken) => Promise<unknown> = api.registerDevice): Promise<boolean> {
  const device = await nativePushToken();
  if (!device) return false;
  await register(device);
  return true;
}
