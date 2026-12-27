import { describe, expect, it } from 'vitest';
import type { Channel } from '../api/types.ts';
import { alertChannelList, joinedAlertChannels } from './alerts.ts';

const ch = (id: number, name: string, extra: Partial<Channel> = {}) => ({ id, workspaceId: 1, name, public: true, archived: false, createdAt: 0, isMember: true, alerts: true, ...extra }) as Channel;

describe('alert channels', () => {
  it('names up to three channels, then the first two and how many more', () => {
    expect(alertChannelList([])).toBe('');
    expect(alertChannelList(['Deploys'])).toBe('Deploys');
    expect(alertChannelList(['Deploys', 'Billing'])).toBe('Deploys and Billing');
    expect(alertChannelList(['Deploys', 'Billing', 'Uptime'])).toBe('Deploys, Billing and Uptime');
    expect(alertChannelList(['Deploys', 'Billing', 'Uptime', 'Errors', 'Sales'])).toBe('Deploys, Billing and 3 more');
  });

  it('keeps joined, unarchived alerts channels only, by name', () => {
    const list = joinedAlertChannels({
      1: ch(1, 'Uptime'), 2: ch(2, 'Deploys'), 3: ch(3, 'Chat', { alerts: false }), 4: ch(4, 'Old', { archived: true }), 5: ch(5, 'Billing', { isMember: false }),
    });
    expect(list.map((c) => c.name)).toEqual(['Deploys', 'Uptime']);
  });
});
