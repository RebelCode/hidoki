import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n/index.ts';
import { pushSupported } from './push.ts';

afterEach(async () => {
  vi.unstubAllGlobals();
  await setLocale('en');
});

describe('pushSupported', () => {
  it('checks the browser by its API names whatever the interface language', async () => {
    vi.stubGlobal('window', { PushManager: function PushManager() {}, Notification: function Notification() {} });
    vi.stubGlobal('navigator', { serviceWorker: {} });
    expect(pushSupported()).toBe(true);
    await setLocale('ja');
    expect(pushSupported()).toBe(true);
    await setLocale('ru');
    expect(pushSupported()).toBe(true);
  });
});
