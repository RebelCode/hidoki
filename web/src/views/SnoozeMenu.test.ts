import { describe, expect, it, vi } from 'vitest';
import { snoozeEntries } from './SnoozeMenu.tsx';
import { workspaceMenuText } from './WorkspaceMenu.tsx';

const ops = () => ({ snooze: vi.fn(), off: vi.fn(), dnd: vi.fn(), notifications: vi.fn() });
const labels = (e: ReturnType<typeof snoozeEntries>) => e.map((x) => ('label' in x ? x.label : 'heading' in x ? '# ' + x.heading : '---'));

describe('snooze menu', () => {
  it('offers hour choices and the two settings links when nothing is snoozed', () => {
    const o = ops();
    const entries = snoozeEntries(null, 1000, o);
    // Twist offers 1, 4 and 8 hours under a title.
    expect(labels(entries)).toEqual(['# Snooze notifications', '1 hour', '4 hours', '8 hours', '---', 'Do Not Disturb settings', 'Notification settings']);
    (entries[2] as { onSelect: () => void }).onSelect();
    expect(o.snooze).toHaveBeenCalledWith(4);
    (entries[5] as { onSelect: () => void }).onSelect();
    expect(o.dnd).toHaveBeenCalled();
    (entries[6] as { onSelect: () => void }).onSelect();
    expect(o.notifications).toHaveBeenCalled();
  });

  it('leads with the end time and Turn off snooze while snoozed', () => {
    const o = ops();
    const entries = snoozeEntries(5000, 1000, o);
    expect(labels(entries).slice(0, 2)).toEqual([expect.stringMatching(/^# Snoozed until .+ at /), 'Turn off snooze']);
    (entries[1] as { onSelect: () => void }).onSelect();
    expect(o.off).toHaveBeenCalled();
  });

  it('treats a snooze in the past as off', () => {
    expect(labels(snoozeEntries(500, 1000, ops()))[1]).toBe('1 hour');
  });
});

describe('workspace menu text', () => {
  it('uses the Twist wording for the current and other teams', () => {
    expect(workspaceMenuText('Acme')).toEqual({ current: 'Currently viewing the Acme team', switchTo: 'Switch to the Acme team' });
  });
});
