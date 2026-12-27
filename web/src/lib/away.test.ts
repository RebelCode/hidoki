import { describe, expect, it } from 'vitest';
import { activeAway, awayLine, awayPhase, backIn, localTime, ownAwayMessage } from './away.ts';
import { fromLocalInput, isSnoozed, snoozeUntilFor, snoozedUntil, toLocalInput } from './snooze.ts';

const DAY = 86400;
const base = Date.UTC(2026, 11, 1, 12) / 1000;

describe('away', () => {
  it('tells active, scheduled and over apart', () => {
    expect(awayPhase({ type: 'vacation', from: base - DAY, to: base + DAY }, base)).toBe('active');
    expect(awayPhase({ type: 'vacation', from: base + DAY, to: base + 2 * DAY }, base)).toBe('scheduled');
    expect(awayPhase({ type: 'vacation', from: base - 3 * DAY, to: base - DAY }, base)).toBe('over');
    expect(awayPhase({ type: 'other' }, base)).toBe('active');
    expect(awayPhase(null, base)).toBeNull();
  });
  it('only shows an away that has started and not ended', () => {
    expect(activeAway({ type: 'vacation', from: base + DAY }, base)).toBeNull();
    expect(activeAway({ type: 'vacation', to: base - 1 }, base)).toBeNull();
    expect(activeAway({ type: 'sickleave', to: base + DAY }, base)?.type).toBe('sickleave');
  });
  it('words the status like Twist', () => {
    expect(awayLine({ type: 'vacation', to: Date.UTC(2026, 11, 8, 12) / 1000 }, 'UTC')).toBe('On vacation until Dec 8');
    expect(awayLine({ type: 'parental' })).toBe('On parental leave');
    expect(awayLine({ type: 'other' })).toBe('Time off');
  });
  it('counts the days back', () => {
    expect(backIn({ type: 'vacation', to: base + 3600 }, base)).toBe('Back tomorrow');
    expect(backIn({ type: 'vacation', to: base + 4 * DAY - 60 }, base)).toBe('Back in 4 days');
    expect(backIn({ type: 'vacation' }, base)).toBeNull();
  });
  it('writes your own message with the right plural', () => {
    expect(ownAwayMessage({ type: 'vacation', from: base - DAY, to: base + 4 * DAY }, base)).toBe('Have a great 5 days off!');
    expect(ownAwayMessage({ type: 'sickleave', from: base + DAY, to: base + 2 * DAY }, base)).toBe('Your 1 day of sick leave is booked. Hope you feel better soon!');
    expect(ownAwayMessage({ type: 'vacation', from: base - 3 * DAY, to: base - DAY }, base)).toBeNull();
  });
  it('shows the local time in the person\'s zone', () => {
    expect(localTime('Asia/Tokyo', Date.UTC(2026, 11, 1, 12))).toMatch(/9:00\s?PM/);
    expect(localTime('Nowhere/Land', 0)).toBeNull();
    expect(localTime(undefined)).toBeNull();
  });
});

describe('snooze', () => {
  it('computes the end and whether it is on', () => {
    expect(snoozeUntilFor(2, 1000)).toBe(1000 + 7200);
    expect(isSnoozed(1000 + 7200, 1000)).toBe(true);
    expect(isSnoozed(900, 1000)).toBe(false);
    expect(isSnoozed(null, 1000)).toBe(false);
  });
  it('reads back what it writes for the date and time field', () => {
    const at = Math.floor(new Date(2026, 11, 3, 18, 30).getTime() / 1000);
    expect(toLocalInput(at)).toBe('2026-12-03T18:30');
    expect(fromLocalInput('2026-12-03T18:30')).toBe(at);
    expect(fromLocalInput('')).toBeNull();
    expect(snoozedUntil(at)).toMatch(/^Snoozed until Dec 3 at 6:30\s?PM$/);
  });
});
