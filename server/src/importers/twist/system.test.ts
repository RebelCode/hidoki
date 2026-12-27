import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeTwistSystem } from './system.ts';

const known: Record<string, Record<number, number>> = { user: { 501: 1 }, channel: { 700: 2 }, thread: { 1000: 3 }, comment: {} };
const lookup = (kind: 'user' | 'channel' | 'thread' | 'comment', id: number) => known[kind]![id];
const norm = (sm: unknown) => JSON.parse(normalizeTwistSystem(sm, lookup) ?? 'null');

test('Twist system messages keep only the allowlisted fields, with ids mapped', () => {
  assert.deepEqual(norm({ type: 'THREAD_PINNED', initiator: 501, initiator_name: 'Ada', channel_id: 700, channel_name: 'Dev', secret: 'x', target_thread_title: 'Plan' }),
    { type: 'THREAD_PINNED', initiator: 1, initiatorName: 'Ada', channelId: 2, channelName: 'Dev' });
  assert.deepEqual(norm({ type: 'REFERENCE', initiator_id: 501, thread_id: 1000, comment_id: 4, channel_id: 999, target_thread_title: 'Plan' }),
    { type: 'REFERENCE', initiatorId: 1, threadId: 3 }, 'unmappable comment and channel ids are dropped, titles never kept');
  assert.deepEqual(norm({ type: 'REFERENCE', thread_id: 4242, initiator_id: 777 }), { type: 'REFERENCE' }, 'an unmappable thread id is dropped');
  assert.deepEqual(norm({ type: 'SOMETHING_NEW', thread_id: 1000, note: 'hi' }), { type: 'SOMETHING_NEW' }, 'unknown types keep only their type');
  assert.equal(normalizeTwistSystem({ type: 'USER_MASK', mask_type: 'integration', poster: 'CI' }, lookup), null);
  assert.deepEqual(norm({ type: 'THREAD_CLOSED', initiator: 501, native: true }), { type: 'THREAD_CLOSED', initiator: 1 }, 'a native flag from outside is never trusted');
});
