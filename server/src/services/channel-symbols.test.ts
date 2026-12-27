import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHANNEL_ICONS, isOneEmoji, symbolColumn, symbolSchema } from './channel-symbols.ts';

test('the allowlist has unique names in grid order', () => {
  assert.equal(new Set(CHANNEL_ICONS).size, CHANNEL_ICONS.length);
  assert.equal(CHANNEL_ICONS[0], 'bell');
  assert.equal(CHANNEL_ICONS.at(-1), 'cart');
  assert.equal(CHANNEL_ICONS.length, 26);
});

test('one emoji passes, including skin tones, ZWJ sequences, flags and keycaps', () => {
  for (const e of ['🚀', '👍🏽', '👩‍💻', '🇲🇹', '#️⃣', '❤️', '☕']) assert.equal(isOneEmoji(e), true, e);
});

test('text, two emoji and long sequences are refused', () => {
  for (const e of ['', 'a', 'ab', '🚀🚀', '🚀 ', 'A🚀', '1', '👨‍👩‍👧‍👦']) assert.equal(isOneEmoji(e), false, JSON.stringify(e));
});

test('the schema takes icons from the allowlist, emoji and null', () => {
  assert.deepEqual(symbolSchema.parse({ kind: 'icon', name: 'bug' }), { kind: 'icon', name: 'bug' });
  assert.deepEqual(symbolSchema.parse({ kind: 'emoji', emoji: '🚀' }), { kind: 'emoji', emoji: '🚀' });
  assert.equal(symbolSchema.parse(null), null);
  assert.equal(symbolSchema.safeParse({ kind: 'icon', name: 'rocket' }).success, false);
  assert.equal(symbolSchema.safeParse({ kind: 'image', url: 'x' }).success, false);
});

test('the stored column keeps only the known keys', () => {
  assert.equal(symbolColumn(null), null);
  assert.equal(symbolColumn(undefined), null);
  assert.equal(symbolColumn({ kind: 'icon', name: 'bell' }), '{"kind":"icon","name":"bell"}');
});
