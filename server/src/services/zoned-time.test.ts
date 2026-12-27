import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localParts, nextLocalTime, zonedEpoch, zoneOffset } from './zoned-time.ts';

const iso = (s: string) => Date.parse(s) / 1000;

test('zonedEpoch reads a wall clock in a zone, across daylight saving changes', () => {
  assert.equal(zonedEpoch('Asia/Tokyo', 2026, 12, 24, 9, 0), iso('2026-12-24T00:00:00Z'));
  assert.equal(zonedEpoch('Europe/London', 2026, 7, 1, 9, 0), iso('2026-07-01T08:00:00Z'));
  assert.equal(zonedEpoch('Europe/London', 2026, 12, 1, 9, 0), iso('2026-12-01T09:00:00Z'));
  // New York moves to EDT on 8 March 2026 at 02:00.
  assert.equal(zonedEpoch('America/New_York', 2026, 3, 8, 9, 0), iso('2026-03-08T13:00:00Z'));
  assert.equal(zonedEpoch('America/New_York', 2026, 3, 7, 9, 0), iso('2026-03-07T14:00:00Z'));
  assert.equal(zonedEpoch('UTC', 2026, 12, 32, 9, 0), iso('2027-01-01T09:00:00Z'), 'days roll over');
  assert.equal(zonedEpoch('Not/AZone', 2026, 1, 1, 9, 0), iso('2026-01-01T09:00:00Z'), 'an unknown zone reads as UTC');
});

test('nextLocalTime is the next 09:00 there, strictly after the given moment', () => {
  const at = iso('2026-12-23T22:40:00Z');
  assert.equal(nextLocalTime('Asia/Tokyo', '09:00', at), iso('2026-12-24T00:00:00Z'), "07:40 in Tokyo: today's 09:00");
  assert.equal(nextLocalTime('Europe/London', '09:00', at), iso('2026-12-24T09:00:00Z'));
  assert.equal(nextLocalTime('UTC', '09:00', iso('2026-12-24T09:00:00Z')), iso('2026-12-25T09:00:00Z'));
  assert.equal(nextLocalTime('America/New_York', '09:00', iso('2026-03-07T15:00:00Z')), iso('2026-03-08T13:00:00Z'), 'over the clock change');
});

test('localParts and zoneOffset', () => {
  assert.deepEqual(localParts('Asia/Tokyo', iso('2026-12-23T22:40:05Z')), { y: 2026, m: 12, d: 24, h: 7, min: 40, s: 5 });
  assert.equal(zoneOffset('Asia/Kolkata', iso('2026-06-01T00:00:00Z')), 5.5 * 3600);
});
