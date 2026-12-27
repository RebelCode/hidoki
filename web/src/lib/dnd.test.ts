import { describe, expect, it } from 'vitest';
import { dndDraft, dndFromDraft, dndSummary, dndTimeOptions } from './snooze.ts';

describe('do not disturb time options', () => {
  it('lists 48 half-hour steps and keeps an off-grid saved time', () => {
    const base = dndTimeOptions('22:00', 'en-GB');
    expect(base).toHaveLength(48);
    expect(base[0].value).toBe('00:00');
    expect(base[47].value).toBe('23:30');
    const odd = dndTimeOptions('21:15', 'en-GB');
    expect(odd).toHaveLength(49);
    expect(odd.map((o) => o.value)).toContain('21:15');
  });
  it('labels times in the chosen format', () => {
    expect(dndTimeOptions(undefined, 'en-GB').find((o) => o.value === '18:00')?.label).toBe('18:00');
    expect(dndTimeOptions(undefined, 'en-US').find((o) => o.value === '18:00')?.label).toMatch(/6:00\s?PM/);
  });
});

describe('do not disturb draft', () => {
  it('starts from 22:00 to 07:00 with nothing set', () => {
    expect(dndDraft(null)).toEqual({ daily: false, start: '22:00', end: '07:00', offDays: [] });
  });
  it('round-trips a saved schedule', () => {
    const saved = { daily: { start: '21:30', end: '06:00' }, offDays: [0, 6] };
    expect(dndFromDraft(dndDraft(saved))).toEqual(saved);
  });
  it('refuses a draft the server would reject', () => {
    expect(dndFromDraft({ daily: false, start: '22:00', end: '07:00', offDays: [] })).toBeNull();
    expect(dndFromDraft({ daily: true, start: '08:00', end: '08:00', offDays: [] })).toBeNull();
  });
  it('allows days off alone and drops the window when it is off', () => {
    expect(dndFromDraft({ daily: false, start: '22:00', end: '07:00', offDays: [6, 0, 6] })).toEqual({ daily: null, offDays: [0, 6] });
  });
  it('summarises the way the Mac settings do', () => {
    expect(dndSummary({ daily: { start: '22:00', end: '07:00' }, offDays: [6, 0] })).toBe('Every day 22:00 to 07:00, Sun, Sat off');
    expect(dndSummary({ daily: null, offDays: [1] })).toBe('Mon off');
  });
});
