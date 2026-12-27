import { describe, expect, it } from 'vitest';
import { BRAND } from '../brand.ts';
import { channelText, fill } from './channelText.ts';

describe('channel delete confirmation', () => {
  it('says the content leaves Hidoki, not Twist', () => {
    const text = fill(channelText.deleteChannelDescription, { channel_name: 'dev', brand: BRAND.name });
    expect(text).toContain('delete the dev channel');
    expect(text).toContain('permanently removed from Hidoki');
    expect(text).not.toContain('Twist');
  });
});
