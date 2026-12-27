import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appPath,
  externalUrl,
  interceptExternalLinks,
  LIMITS,
  listenForNavigate,
  nativeBackState,
  nativeHaptic,
  nativeHas,
  nativeNotify,
  nativeOpenExternal,
  nativePushToken,
  nativeSetBadge,
  nativeSetTheme,
  registerNativePush,
  toNativeNotification,
} from './native.ts';

const ORIGIN = 'https://hidoki.test';
const g = globalThis as { hidokiNative?: unknown; location?: unknown };

function fakeBridge(over: Record<string, unknown> = {}) {
  return {
    platform: 'linux',
    version: '1.0.0',
    capabilities: ['notify', 'badge', 'push', 'openExternal'],
    notify: vi.fn(),
    setBadge: vi.fn(),
    openExternal: vi.fn(),
    pushToken: vi.fn(async () => ({ platform: 'windows', token: 'https://wns2.notify.windows.com/w/?token=abc' })),
    ...over,
  };
}

const payload = { title: 'Launch', body: 'Ada: ship it', url: ORIGIN + '/w/1/ch/2/t/3#c4', tag: 'thread-3' };

beforeEach(() => {
  g.location = { origin: ORIGIN };
});
afterEach(() => {
  delete g.hidokiNative;
  delete g.location;
});

describe('without the bridge', () => {
  it('does nothing and reports no capabilities', async () => {
    for (const c of ['notify', 'badge', 'push', 'openExternal'] as const) expect(nativeHas(c)).toBe(false);
    expect(nativeNotify(payload)).toBe(false);
    expect(() => nativeSetBadge(3)).not.toThrow();
    expect(nativeOpenExternal('https://example.com/')).toBe(false);
    expect(await nativePushToken()).toBeNull();
    const register = vi.fn(async () => ({}));
    expect(await registerNativePush(register)).toBe(false);
    expect(register).not.toHaveBeenCalled();
  });
});

describe('bridge validation', () => {
  it('rejects a bridge of the wrong shape', () => {
    for (const bad of [null, 'yes', 42, fakeBridge({ platform: 'beos' }), fakeBridge({ version: 2 }), fakeBridge({ capabilities: 'notify' })]) {
      g.hidokiNative = bad;
      expect(nativeHas('notify')).toBe(false);
    }
  });

  it('only counts a capability whose method is a function, and ignores unknown names', () => {
    g.hidokiNative = fakeBridge({ capabilities: ['notify', 'badge', 'toString', 'constructor', 7], setBadge: 'nope' });
    expect(nativeHas('notify')).toBe(true);
    expect(nativeHas('badge')).toBe(false);
    expect(nativeHas('push')).toBe(false);
    expect(nativeHas('openExternal')).toBe(false);
  });
});

describe('notify', () => {
  it('hands the shell plain strings and an in-app path', () => {
    const b = fakeBridge();
    g.hidokiNative = b;
    expect(nativeNotify(payload)).toBe(true);
    expect(b.notify).toHaveBeenCalledWith({ title: 'Launch', body: 'Ada: ship it', url: '/w/1/ch/2/t/3#c4', tag: 'thread-3' });
  });

  it('caps lengths at the contract limits', () => {
    const n = toNativeNotification({ ...payload, title: 't'.repeat(500), body: 'b'.repeat(5000), tag: 'g'.repeat(500) }, ORIGIN)!;
    expect([n.title.length, n.body.length, n.tag.length]).toEqual([LIMITS.title, LIMITS.body, LIMITS.tag]);
  });

  it('drops events that are not the server shape, and is only offered when the shell has notify', () => {
    const b = fakeBridge();
    g.hidokiNative = b;
    for (const bad of [null, 'x', { ...payload, title: 5 }, { ...payload, url: undefined }, { ...payload, url: '/' + 'a'.repeat(LIMITS.url) }, { title: 'a', body: 'b', url: '/' }]) {
      expect(nativeNotify(bad)).toBe(false);
    }
    expect(b.notify).not.toHaveBeenCalled();
    g.hidokiNative = fakeBridge({ capabilities: ['badge'] });
    expect(nativeNotify(payload)).toBe(false);
  });

  it('survives a shell method that throws', () => {
    g.hidokiNative = fakeBridge({ notify: () => { throw new Error('boom'); } });
    expect(() => nativeNotify(payload)).not.toThrow();
  });
});

describe('appPath', () => {
  it('keeps only the path, so a URL can never leave the app', () => {
    expect(appPath(ORIGIN + '/w/1/inbox?x=1#c2', ORIGIN)).toBe('/w/1/inbox?x=1#c2');
    expect(appPath('/w/1/msg/5', ORIGIN)).toBe('/w/1/msg/5');
    expect(appPath('https://evil.example/w/1/inbox', ORIGIN)).toBe('/w/1/inbox');
    expect(appPath('//evil.example', ORIGIN)).toBe('/');
    expect(appPath('https://evil.example//other.example/x', ORIGIN)).toBeNull();
    expect(appPath(42, ORIGIN)).toBeNull();
    expect(appPath(undefined, ORIGIN)).toBeNull();
  });
});

describe('badge', () => {
  it('sends a whole, non-negative count', () => {
    const b = fakeBridge();
    g.hidokiNative = b;
    nativeSetBadge(4);
    nativeSetBadge(-2);
    nativeSetBadge(2.7);
    nativeSetBadge(Number.NaN);
    expect(b.setBadge.mock.calls).toEqual([[4], [0], [2]]);
  });
});

describe('theme', () => {
  it('sends the mode only when the shell has the theme capability and a setTheme method', () => {
    const old = fakeBridge();
    g.hidokiNative = old;
    expect(nativeHas('theme')).toBe(false);
    expect(() => nativeSetTheme('dark')).not.toThrow();

    const noMethod = fakeBridge({ capabilities: ['theme'] });
    g.hidokiNative = noMethod;
    expect(nativeHas('theme')).toBe(false);

    const setTheme = vi.fn();
    g.hidokiNative = fakeBridge({ capabilities: ['theme'], setTheme });
    expect(nativeHas('theme')).toBe(true);
    nativeSetTheme('system');
    nativeSetTheme('light');
    nativeSetTheme('dark');
    nativeSetTheme('blue' as never);
    expect(setTheme.mock.calls).toEqual([['system'], ['light'], ['dark']]);
  });

  it('survives a shell setTheme that throws', () => {
    g.hidokiNative = fakeBridge({ capabilities: ['theme'], setTheme: () => { throw new Error('boom'); } });
    expect(() => nativeSetTheme('dark')).not.toThrow();
  });
});

describe('external links', () => {
  it('only other-origin http(s) and mailto links count as external', () => {
    expect(externalUrl('https://example.com/a', ORIGIN)).toBe('https://example.com/a');
    expect(externalUrl('http://example.com', ORIGIN)).toBe('http://example.com/');
    expect(externalUrl('mailto:someone@example.com', ORIGIN)).toBe('mailto:someone@example.com');
    expect(externalUrl(ORIGIN + '/w/1/inbox', ORIGIN)).toBeNull();
    expect(externalUrl('/api/v1/files/1', ORIGIN)).toBeNull();
    expect(externalUrl('javascript:alert(1)', ORIGIN)).toBeNull();
    expect(externalUrl('data:text/html,hi', ORIGIN)).toBeNull();
    expect(externalUrl('file:///etc/passwd', ORIGIN)).toBeNull();
  });

  it('a click on an external link goes to the shell; app-handled and in-app links are left alone', () => {
    const b = fakeBridge();
    g.hidokiNative = b;
    let onClick: ((e: unknown) => void) | undefined;
    const target = { addEventListener: (_: string, fn: (e: unknown) => void) => void (onClick = fn), removeEventListener: vi.fn() };
    const stop = interceptExternalLinks(target as never);
    const click = (href: string, over: Record<string, unknown> = {}) => {
      const e = { defaultPrevented: false, button: 0, target: { closest: () => ({ href }) }, preventDefault: vi.fn(), ...over };
      onClick!(e);
      return e.preventDefault;
    };
    expect(click('https://example.com/doc')).toHaveBeenCalled();
    expect(b.openExternal).toHaveBeenCalledWith('https://example.com/doc');
    expect(click(ORIGIN + '/w/1/inbox')).not.toHaveBeenCalled();
    expect(click('https://example.com/viewer', { defaultPrevented: true })).not.toHaveBeenCalled();
    expect(click('https://example.com/middle', { button: 1 })).not.toHaveBeenCalled();
    expect(b.openExternal).toHaveBeenCalledTimes(1);
    stop();
    expect(target.removeEventListener).toHaveBeenCalled();
  });
});

describe('back state and haptics', () => {
  const android = (over: Record<string, unknown> = {}) => ({
    ...fakeBridge({ platform: 'android', capabilities: ['notify', 'back', 'haptics'] }),
    backState: vi.fn(),
    haptic: vi.fn(),
    ...over,
  });

  it('works beside the theme capability', () => {
    const b = { ...android({ capabilities: ['theme', 'back', 'haptics'] }), setTheme: vi.fn() };
    g.hidokiNative = b;
    for (const c of ['theme', 'back', 'haptics'] as const) expect(nativeHas(c), c).toBe(true);
    nativeSetTheme('dark');
    nativeBackState(true);
    nativeHaptic('light');
    expect([b.setTheme.mock.calls, b.backState.mock.calls, b.haptic.mock.calls]).toEqual([[['dark']], [[true]], [['light']]]);
  });

  it('sends nothing without the bridge or without the capability', () => {
    expect(() => nativeBackState(true)).not.toThrow();
    expect(() => nativeHaptic('light')).not.toThrow();
    const b = android({ capabilities: ['notify'] });
    g.hidokiNative = b;
    expect(nativeHas('back')).toBe(false);
    expect(nativeHas('haptics')).toBe(false);
    nativeBackState(true);
    nativeHaptic('success');
    expect(b.backState).not.toHaveBeenCalled();
    expect(b.haptic).not.toHaveBeenCalled();
  });

  it('only counts the capabilities when their methods exist', () => {
    g.hidokiNative = android({ backState: 'nope', haptic: undefined });
    expect(nativeHas('back')).toBe(false);
    expect(nativeHas('haptics')).toBe(false);
  });

  it('sends a plain boolean back state', () => {
    const b = android();
    g.hidokiNative = b;
    nativeBackState(true);
    nativeBackState(false);
    nativeBackState('yes' as never);
    expect(b.backState.mock.calls).toEqual([[true], [false], [false]]);
  });

  it('sends only the known haptic kinds', () => {
    const b = android();
    g.hidokiNative = b;
    nativeHaptic('light');
    nativeHaptic('success');
    nativeHaptic('heavy' as never);
    nativeHaptic({ toString: () => 'light' } as never);
    expect(b.haptic.mock.calls).toEqual([['light'], ['success']]);
  });

  it('survives a shell method that throws', () => {
    g.hidokiNative = android({ backState: () => { throw new Error('gone'); }, haptic: () => { throw new Error('gone'); } });
    expect(() => nativeBackState(true)).not.toThrow();
    expect(() => nativeHaptic('light')).not.toThrow();
  });
});

describe('hidoki:navigate', () => {
  it('routes in-app and marks the event handled', () => {
    let handler: ((e: unknown) => void) | undefined;
    const target = { addEventListener: (type: string, fn: (e: unknown) => void) => void (type === 'hidoki:navigate' && (handler = fn)), removeEventListener: vi.fn() };
    const navigate = vi.fn();
    listenForNavigate(target as never, navigate);
    const ok = { detail: { url: ORIGIN + '/w/1/ch/2/t/3' }, preventDefault: vi.fn() };
    handler!(ok);
    expect(navigate).toHaveBeenCalledWith('/w/1/ch/2/t/3');
    expect(ok.preventDefault).toHaveBeenCalled();
    const bad = { detail: { url: 7 }, preventDefault: vi.fn() };
    handler!(bad);
    handler!({ detail: null, preventDefault: vi.fn() });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(bad.preventDefault).not.toHaveBeenCalled();
  });
});

describe('push token', () => {
  it('registers a valid token', async () => {
    g.hidokiNative = fakeBridge({ pushToken: async () => ({ platform: 'android', token: 'fcm-token' }) });
    const register = vi.fn(async () => ({}));
    expect(await registerNativePush(register)).toBe(true);
    expect(register).toHaveBeenCalledWith({ platform: 'android', token: 'fcm-token' });
  });

  it('ignores a token of the wrong shape or a failing shell', async () => {
    const register = vi.fn(async () => ({}));
    for (const result of [null, { platform: 'ios', token: 'x' }, { platform: 'android', token: '' }, { platform: 'android', token: 5 }, { platform: 'android', token: 'x'.repeat(LIMITS.token + 1) }]) {
      g.hidokiNative = fakeBridge({ pushToken: async () => result });
      expect(await registerNativePush(register)).toBe(false);
    }
    g.hidokiNative = fakeBridge({ pushToken: async () => { throw new Error('no play services'); } });
    expect(await registerNativePush(register)).toBe(false);
    g.hidokiNative = fakeBridge({ capabilities: ['notify'] });
    expect(await registerNativePush(register)).toBe(false);
    expect(register).not.toHaveBeenCalled();
  });
});
