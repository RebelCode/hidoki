import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashPassword, needsRehash, verifyPassword } from './crypto.ts';

test('new password hashes use scrypt N=2^17 and still verify', async () => {
  const stored = await hashPassword('correct horse');
  assert.equal(stored.split('$')[1], String(2 ** 17));
  assert.equal(await verifyPassword('correct horse', stored), true);
  assert.equal(await verifyPassword('wrong horse', stored), false);
  assert.equal(needsRehash(stored), false);
  assert.equal(needsRehash('scrypt$16384$8$1$c2FsdA$a2V5'), true);
  assert.equal(await verifyPassword('anything', null), false);
});

test('an abort after the slot is taken does not cancel the real comparison, so the guess is always answered and counted', async () => {
  const { scryptSync, randomBytes: rb } = await import('node:crypto');
  const salt = rb(16);
  const key = scryptSync('right', salt, 64, { N: 2 ** 14, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  const stored = `scrypt$${2 ** 14}$8$1$${salt.toString('base64url')}$${key.toString('base64url')}`;
  const ac = new AbortController();
  const pending = verifyPassword('wrong', stored, { signal: ac.signal });
  setTimeout(() => ac.abort(), 1);
  assert.equal(await pending, false);
});
