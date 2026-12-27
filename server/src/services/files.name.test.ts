import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeFileName } from './files.ts';

test('dot names and path separators never survive as a file name', () => {
  for (const name of ['..', '.', ' .. ', '...']) assert.equal(safeFileName(name), 'file', name);
  assert.equal(safeFileName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeFileName('a\\b/c'), 'a_b_c');
  assert.equal(safeFileName('.env'), '.env');
});
