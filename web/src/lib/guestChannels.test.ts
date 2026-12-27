import { describe, expect, it } from 'vitest';
import { guestChannelText } from './guestChannels.ts';

const ch = (id: number, pub: boolean) => ({ id, name: 'c' + id, public: pub });

describe('guestChannelText', () => {
  it('counts channels and says public and private', () => {
    const t = guestChannelText('Gus', [ch(1, true), ch(2, false), ch(3, false)]);
    expect(t.summary).toBe('Gus is part of 3 channels:');
    expect(t.detail).toBe('1 public channel, 2 private channels');
    expect(t.confirm).toBe('Are you sure you want to remove this guest from 3 channels?');
  });

  it('uses the singular for one channel', () => {
    const t = guestChannelText('Gus', [ch(1, false)]);
    expect(t.summary).toBe('Gus is part of 1 channel:');
    expect(t.detail).toBe('1 private channel');
    expect(t.confirm).toBe('Are you sure you want to remove this guest from 1 channel?');
  });

  it('has nothing to detail for a guest in no channel', () => {
    expect(guestChannelText('Gus', []).detail).toBe('');
  });
});
