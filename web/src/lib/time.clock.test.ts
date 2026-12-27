import { describe, expect, it } from 'vitest';
import { clockTime } from './time.ts';
import { hour12For, setTimeFormat, type TimeFormat } from './prefs.ts';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

describe('clockTime', () => {
  it('writes what toLocaleTimeString writes, for each locale and clock setting', () => {
    const times = [0, 1_700_000_000, 1_796_700_000, 1_796_743_800, 1_796_786_399];
    let checked = 0;
    for (const format of ['system', '12h', '24h'] as TimeFormat[]) {
      setTimeFormat(format);
      for (const locale of ['en-GB', 'en-US', 'de', 'ja', 'pt-BR']) {
        for (const at of times) {
          const expected = new Date(at * 1000).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', hour12: hour12For(format) });
          expect(clockTime(at, locale)).toBe(expected);
          checked++;
        }
      }
    }
    expect(checked).toBe(75);
  });

  it('follows a change of time zone, even where the zones agree on the offset at the time shown', () => {
    const was = process.env.TZ;
    try {
      setTimeFormat('24h');
      const january = Date.UTC(2026, 0, 15, 18, 0) / 1000;
      const july = Date.UTC(2026, 6, 15, 18, 0) / 1000;
      process.env.TZ = 'America/Denver';
      expect(clockTime(january, 'en-US')).toBe('11:00');
      process.env.TZ = 'America/Phoenix';
      expect(clockTime(july, 'en-US')).toBe('11:00');
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });

  it('follows a change of clock setting', () => {
    setTimeFormat('24h');
    const at = 1_796_743_800;
    const h24 = clockTime(at, 'en-US');
    setTimeFormat('12h');
    expect(clockTime(at, 'en-US')).not.toBe(h24);
    expect(clockTime(at, 'en-US')).toMatch(/AM|PM/);
  });
});
