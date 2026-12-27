import { describe, expect, it } from 'vitest';
import { addDays, customError, dayLabel, dueChip, dueFromDate, dueOptions, fromLocalFields, laterOptions, localDay, REMIND_CUSTOM_MIN_SEC, reminderOptions, nextLocal, parseTypedTime, sharedZone, toLocalFields, zonedEpoch } from './laterTimes.ts';

const iso = (s: string) => Date.parse(s) / 1000;
const ids = (o: { id: string }[]) => o.map((x) => x.id);
const hana = { name: 'Hana Sato', shortName: 'Hana', timezone: 'Asia/Tokyo' };

describe('laterOptions', () => {
  // Monday 21 Dec 2026, 23:40 in London.
  const now = iso('2026-12-21T23:40:00Z');

  it("offers the recipient's morning in their zone, then tomorrow and Monday in mine", () => {
    const o = laterOptions({ now, myZone: 'Europe/London', recipients: [hana] });
    expect(ids(o)).toEqual(['theirMorning', 'tomorrow', 'monday']);
    expect(o[0]!.label).toBe("Hana's morning");
    // 08:40 on Tuesday in Tokyo: its 09:00 is 20 minutes away, so it counts.
    expect(o[0]!.at).toBe(iso('2026-12-22T00:00:00Z'));
    expect(o[1]!.at).toBe(iso('2026-12-22T09:00:00Z'));
    expect(o[2]!.at).toBe(iso('2026-12-28T09:00:00Z'));
  });

  it("skips their morning when it's less than 15 minutes away", () => {
    const close = iso('2026-12-21T23:50:00Z');
    const o = laterOptions({ now: close, myZone: 'Europe/London', recipients: [hana] });
    expect(o[0]!.at).toBe(iso('2026-12-23T00:00:00Z'));
    const closer = iso('2026-12-22T23:50:00Z');
    expect(laterOptions({ now: closer, myZone: 'Europe/London', recipients: [hana] })[0]!.at).toBe(iso('2026-12-24T00:00:00Z'));
  });

  it('hides their morning when they share my offset, when zones are mixed, or without a zone', () => {
    expect(ids(laterOptions({ now, myZone: 'Europe/London', recipients: [{ ...hana, timezone: 'Europe/Lisbon' }] }))).toEqual(['tomorrow', 'monday']);
    expect(ids(laterOptions({ now, myZone: 'Europe/London', recipients: [hana, { name: 'Bo', timezone: 'America/New_York' }] }))).toEqual(['tomorrow', 'monday']);
    expect(ids(laterOptions({ now, myZone: 'Europe/London', recipients: [{ name: 'Bo' }] }))).toEqual(['tomorrow', 'monday']);
    expect(ids(laterOptions({ now, myZone: 'Europe/London' }))).toEqual(['tomorrow', 'monday']);
  });

  it('says "Their morning" when several people share the zone', () => {
    const o = laterOptions({ now, myZone: 'Europe/London', recipients: [hana, { name: 'Kenji Ito', timezone: 'Asia/Tokyo' }] });
    expect(o[0]!.label).toBe('Their morning');
  });

  it('hides Monday morning when tomorrow is Monday', () => {
    const sunday = iso('2026-12-27T15:00:00Z');
    expect(ids(laterOptions({ now: sunday, myZone: 'Europe/London' }))).toEqual(['tomorrow']);
    const saturday = iso('2026-12-26T15:00:00Z');
    const o = laterOptions({ now: saturday, myZone: 'Europe/London' });
    expect(o.find((x) => x.id === 'monday')!.at).toBe(iso('2026-12-28T09:00:00Z'));
  });

  it('keeps 09:00 across a daylight saving change', () => {
    // New York springs forward on Sunday 8 March 2026.
    const sat = iso('2026-03-07T20:00:00Z');
    const o = laterOptions({ now: sat, myZone: 'America/New_York' });
    expect(o.find((x) => x.id === 'tomorrow')!.at).toBe(iso('2026-03-08T13:00:00Z'));
    // London falls back on Sunday 25 October 2026.
    const london = laterOptions({ now: iso('2026-10-24T20:00:00Z'), myZone: 'Europe/London' });
    expect(london.find((x) => x.id === 'tomorrow')!.at).toBe(iso('2026-10-25T09:00:00Z'));
    expect(london.find((x) => x.id === 'monday')!.at).toBe(iso('2026-10-26T09:00:00Z'));
  });
});

describe('zoned helpers', () => {
  it('reads wall clocks', () => {
    expect(zonedEpoch('Asia/Tokyo', 2026, 12, 24, 9, 0)).toBe(iso('2026-12-24T00:00:00Z'));
    expect(nextLocal('UTC', 9, 0, iso('2026-12-24T09:00:00Z'))).toBe(iso('2026-12-25T09:00:00Z'));
    expect(sharedZone([hana, { name: 'K', timezone: 'Asia/Tokyo' }])).toBe('Asia/Tokyo');
    expect(sharedZone([])).toBeNull();
  });
});

describe('custom time', () => {
  const now = iso('2026-12-21T12:00:00Z');
  it('must be a minute ahead and within a year', () => {
    expect(customError(now + 30, now)).toBe('Pick a time in the future.');
    expect(customError(null, now)).toBe('Pick a time in the future.');
    expect(customError(now + 366 * 86400, now)).toBe('Pick a time within a year.');
    expect(customError(now + 3600, now)).toBeNull();
  });
  it('round-trips the local date and time fields', () => {
    const at = fromLocalFields('2026-12-24', '09:30')!;
    expect(toLocalFields(at)).toEqual({ date: '2026-12-24', time: '09:30' });
    expect(fromLocalFields('2026-12-24', '25:00')).toBeNull();
  });
  it('reads typed times', () => {
    expect(parseTypedTime('9')).toBe('09:00');
    expect(parseTypedTime('9:30 pm')).toBe('21:30');
    expect(parseTypedTime('12am')).toBe('00:00');
    expect(parseTypedTime('21.15')).toBe('21:15');
    expect(parseTypedTime('soon')).toBeNull();
  });
});

describe('reminderOptions (entry 22)', () => {
  const ids = (o: { id: string }[]) => o.map((x) => x.id);
  it('offers In 1 hour, This afternoon, then Send later\'s Tomorrow morning and Monday morning, in that order', () => {
    // Monday 21 Dec 2026, 10:02 in London.
    const now = iso('2026-12-21T10:02:00Z');
    const o = reminderOptions({ now, myZone: 'Europe/London' });
    expect(ids(o)).toEqual(['hour', 'afternoon', 'tomorrow', 'monday']);
    expect(o.map((x) => x.label)).toEqual(['In 1 hour', 'This afternoon', 'Tomorrow morning', 'Monday morning']);
    expect(o[0]!.at).toBe(iso('2026-12-21T11:05:00Z'));
    expect(o[1]!.at).toBe(iso('2026-12-21T14:00:00Z'));
    expect(o[2]!.at).toBe(iso('2026-12-22T09:00:00Z'));
    expect(o[3]!.at).toBe(iso('2026-12-28T09:00:00Z'));
    const later = laterOptions({ now, myZone: 'Europe/London' });
    expect(o.slice(2).map((x) => [x.label, x.at])).toEqual(later.map((x) => [x.label, x.at]));
  });

  it('hides This afternoon from 13:00, and Monday morning on Sunday like Send later', () => {
    expect(ids(reminderOptions({ now: iso('2026-12-21T13:00:00Z'), myZone: 'Europe/London' }))).toEqual(['hour', 'tomorrow', 'monday']);
    expect(ids(reminderOptions({ now: iso('2026-12-27T09:00:00Z'), myZone: 'Europe/London' }))).toEqual(['hour', 'afternoon', 'tomorrow']);
  });

  it('wants a custom reminder at least five minutes ahead', () => {
    const now = iso('2026-12-21T10:00:00Z');
    expect(customError(now + 120, now, REMIND_CUSTOM_MIN_SEC)).toBe('Pick a time in the future.');
    expect(customError(now + 300, now, REMIND_CUSTOM_MIN_SEC)).toBeNull();
    expect(customError(now + 366 * 86400, now, REMIND_CUSTOM_MIN_SEC)).toBe('Pick a time within a year.');
  });
});

describe('dueOptions and chips (entry 22)', () => {
  const ids = (o: { id: string }[]) => o.map((x) => x.id);
  it('offers Today, Tomorrow, This Friday and Next week as the end of each day', () => {
    const o = dueOptions(iso('2026-12-22T10:00:00Z'), 'Europe/London');
    expect(ids(o)).toEqual(['today', 'tomorrow', 'friday', 'nextWeek']);
    expect(o.map((x) => x.at)).toEqual([iso('2026-12-22T23:59:00Z'), iso('2026-12-23T23:59:00Z'), iso('2026-12-25T23:59:00Z'), iso('2026-12-28T23:59:00Z')]);
  });

  it('hides This Friday from Friday to Sunday', () => {
    for (const day of ['2026-12-25', '2026-12-26', '2026-12-27']) {
      expect(ids(dueOptions(iso(day + 'T10:00:00Z'), 'Europe/London'))).toEqual(['today', 'tomorrow', 'nextWeek']);
    }
  });

  it('says Due today, Due tomorrow, Due <day>, or Overdue', () => {
    const now = iso('2026-12-22T10:00:00Z');
    expect(dueChip(iso('2026-12-22T23:59:00Z'), now, 'Europe/London', 'en-GB')).toEqual({ text: 'Due today', overdue: false });
    expect(dueChip(iso('2026-12-23T23:59:00Z'), now, 'Europe/London', 'en-GB')).toEqual({ text: 'Due tomorrow', overdue: false });
    expect(dueChip(iso('2026-12-25T23:59:00Z'), now, 'Europe/London', 'en-GB').text).toBe('Due Fri 25 Dec');
    expect(dueChip(iso('2026-12-18T23:59:00Z'), now, 'Europe/London', 'en-GB')).toEqual({ text: 'Overdue · Fri 18 Dec', overdue: true });
    expect(dueFromDate('2026-12-24', 'Europe/London')).toBe(iso('2026-12-24T23:59:00Z'));
  });
});

describe('dueOptions', () => {
  const day = (o: { id: string; day: string }[]) => Object.fromEntries(o.map((x) => [x.id, x.day]));

  it('offers Today, Tomorrow, This Friday and Next week (Monday) from Monday to Thursday', () => {
    // Monday 21 Dec 2026, 10:00 in London.
    expect(day(dueOptions(iso('2026-12-21T10:00:00Z'), 'Europe/London'))).toEqual({ today: '2026-12-21', tomorrow: '2026-12-22', friday: '2026-12-25', nextWeek: '2026-12-28' });
    // Thursday.
    expect(day(dueOptions(iso('2026-12-24T10:00:00Z'), 'Europe/London')).friday).toBe('2026-12-25');
  });

  it('leaves out This Friday from Friday to Sunday', () => {
    for (const at of ['2026-12-25T10:00:00Z', '2026-12-26T10:00:00Z', '2026-12-27T10:00:00Z']) {
      const o = dueOptions(iso(at), 'Europe/London');
      expect(ids(o)).toEqual(['today', 'tomorrow', 'nextWeek']);
      expect(day(o).nextWeek).toBe('2026-12-28');
    }
  });

  it('works out the day in my own zone, and adds days across months', () => {
    // 23:40 UTC on Monday is already Tuesday in Tokyo.
    expect(localDay(iso('2026-12-21T23:40:00Z'), 'Asia/Tokyo')).toBe('2026-12-22');
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(dayLabel('2026-12-27', 'en-GB')).toBe('Sun 27 Dec');
  });
});
