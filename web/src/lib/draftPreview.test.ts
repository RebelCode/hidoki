import { describe, expect, it } from 'vitest';
import { notifyDraftChange, onDraftChange } from './composerBus.ts';
import { draftText } from './rowStatus.ts';

const storage = (entries: Record<string, string>) => ({ getItem: (k: string) => entries[k] ?? null });

describe('thread row draft preview', () => {
  it('returns the unsent reply on one line', () => {
    expect(draftText(5, storage({ 'hidoki-draft:t5': '  first line\n\nsecond   line ' }))).toBe('first line second line');
  });
  it('reads like a snippet: mentions as @Name, links as their text, no list marks', () => {
    expect(draftText(8, storage({ 'hidoki-draft:t8': '- ask [Bob](mention://user/2) about [the report](https://example.com/r)' }))).toBe('ask @Bob about the report');
  });
  it('still shows a draft that is only code', () => {
    expect(draftText(9, storage({ 'hidoki-draft:t9': '```\nnpm ci\n```' }))).toBe('```\nnpm ci\n```'.replace(/\s+/g, ' '));
  });
  it('is empty without a draft or with a blank one', () => {
    expect(draftText(6, storage({ 'hidoki-draft:t6': ' \n ' }))).toBe('');
    expect(draftText(7, storage({}))).toBe('');
  });
  it('tells listeners when a draft is saved, until they unsubscribe', () => {
    let calls = 0;
    const off = onDraftChange(() => calls++);
    notifyDraftChange();
    off();
    notifyDraftChange();
    expect(calls).toBe(1);
  });
});
