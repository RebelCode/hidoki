import { assert, test } from 'vitest';
import type { Part } from '../api/types.ts';
import { controlNote, emitInteractionEvent, hostOf, knownParts, nextControlState, onInteractionEvent, webLink, type ControlState } from './interactions.ts';

const idle: ControlState = { status: 'idle' };

test('a click waits for its own interaction, then shows the answer', () => {
  let s = nextControlState(idle, { type: 'click' });
  assert.deepEqual(s, { status: 'pending', interactionId: null });
  s = nextControlState(s, { type: 'accepted', interactionId: 7 });
  assert.deepEqual(nextControlState(s, { type: 'answered', interaction: { id: 8, status: 'done', message: 'other' } }), s, "another click's answer is ignored");
  assert.deepEqual(nextControlState(s, { type: 'answered', interaction: { id: 7, status: 'pending', message: null } }), s);
  assert.deepEqual(nextControlState(s, { type: 'answered', interaction: { id: 7, status: 'done', message: 'Shipped' } }), { status: 'done', message: 'Shipped' });
  assert.deepEqual(nextControlState(s, { type: 'answered', interaction: { id: 7, status: 'error', message: 'No' } }), { status: 'error', message: 'No' });
});

test('30 seconds without an answer says so; a late answer still lands; a stale post asks to retry', () => {
  const pending = nextControlState(nextControlState(idle, { type: 'click' }), { type: 'accepted', interactionId: 3 });
  const late = nextControlState(pending, { type: 'timeout' });
  assert.equal(controlNote(late, 'Deploy Bot'), 'No response from Deploy Bot');
  assert.deepEqual(nextControlState(late, { type: 'answered', interaction: { id: 3, status: 'done', message: 'Done' } }), { status: 'done', message: 'Done' });
  assert.deepEqual(nextControlState({ status: 'done', message: null }, { type: 'timeout' }), { status: 'done', message: null }, 'a timeout after the answer changes nothing');
  assert.equal(controlNote(nextControlState(pending, { type: 'stale' }), 'X'), 'This message changed. Try again.');
  assert.deepEqual(nextControlState(pending, { type: 'failed' }), idle);
  assert.equal(controlNote(pending, 'X'), null);
});

test('unknown part types are skipped; link hosts are shown', () => {
  const parts = [{ type: 'text', markdown: 'a' }, { type: 'hologram' }, { type: 'card', title: 'c' }] as unknown as Part[];
  assert.deepEqual(knownParts(parts).map((p) => p.type), ['text', 'card']);
  assert.deepEqual(knownParts(undefined), []);
  assert.equal(hostOf('https://ci.example.com/run/1'), 'ci.example.com');
  assert.equal(hostOf('not a url'), '');
});

test('part links open only as plain http(s) URLs', () => {
  for (const url of ['https://ci.example.com/run/1', 'http://example.com/a?b#c']) assert.equal(webLink(url), url);
  for (const url of [undefined, '', 'javascript:alert(1)', ' javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd',
    '//evil.example', 'https://ok.example/\r\nx', 'https://ok.example/a b', 'java\nscript:alert(1)']) {
    assert.equal(webLink(url), null, JSON.stringify(url));
  }
});

test('interaction events reach listeners until they unsubscribe', () => {
  const seen: number[] = [];
  const off = onInteractionEvent((i) => seen.push(i.id));
  emitInteractionEvent({ id: 1, status: 'done' });
  emitInteractionEvent({ nope: true });
  off();
  emitInteractionEvent({ id: 2, status: 'done' });
  assert.deepEqual(seen, [1]);
});
