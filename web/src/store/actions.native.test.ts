import { afterEach, describe, expect, it, vi } from 'vitest';
import { pushSupported } from '../lib/push.ts';
import { handleEvent } from './actions.ts';
import { getState, setState } from './store.ts';

const g = globalThis as { hidokiNative?: unknown; location?: unknown; window?: unknown };
const bridge = () => ({ platform: 'windows', version: '1.0.0', capabilities: ['notify'], notify: vi.fn(), setBadge: vi.fn(), openExternal: vi.fn(), pushToken: vi.fn() });
const event = { type: 'notification', workspaceId: 2, data: { title: 'Launch', body: 'Ada: hi', url: 'https://hidoki.test/w/2/ch/1/t/9', tag: 'thread-9' } };

afterEach(() => {
  delete g.hidokiNative;
  delete g.location;
});

describe('realtime notification events', () => {
  it('leave the store untouched without a bridge', () => {
    const before = getState();
    handleEvent(event);
    expect(getState()).toBe(before);
  });

  it('go to the shell, whichever workspace is open', () => {
    g.location = { origin: 'https://hidoki.test' };
    const b = bridge();
    g.hidokiNative = b;
    setState((s) => ({ ...s, wsId: 1 }));
    const before = getState();
    handleEvent(event);
    expect(b.notify).toHaveBeenCalledWith({ title: 'Launch', body: 'Ada: hi', url: '/w/2/ch/1/t/9', tag: 'thread-9' });
    expect(getState()).toBe(before);
  });
});

describe('Web Push in a shell', () => {
  it('is off when the shell shows notifications itself', () => {
    g.window = { PushManager: {}, Notification: {} };
    Object.defineProperty(globalThis.navigator, 'serviceWorker', { value: {}, configurable: true });
    try {
      expect(pushSupported()).toBe(true);
      g.hidokiNative = bridge();
      expect(pushSupported()).toBe(false);
    } finally {
      delete g.window;
      delete (globalThis.navigator as { serviceWorker?: unknown }).serviceWorker;
    }
  });
});
