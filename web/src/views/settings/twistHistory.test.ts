import { expect, test } from 'vitest';
import { historyText } from './twistHistory.ts';

const day = () => '1 May 2026';

test('says how much older Twist history is still coming, or missing and since when', () => {
  expect(historyText({ reading: false, missing: 0, since: null }, day)).toBeNull();
  expect(historyText({ reading: true, missing: 38490, since: null }, day)).toBe('Older Twist history is still being copied. Messages left: 38,490.');
  expect(historyText({ reading: false, missing: 5, since: null }, day)).toBe('Some older Twist messages could not be read. Missing: 5.');
  expect(historyText({ reading: false, missing: 5, since: 1 }, day)).toBe('Twist only returned messages from 1 May 2026 on. Missing: 5.');
});
