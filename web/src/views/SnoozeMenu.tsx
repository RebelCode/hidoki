import { useNavigate } from 'react-router';
import { isSnoozed, SNOOZE_TEXT, snoozedUntil, snoozeUntilFor } from '../lib/snooze.ts';
import { clearSnooze, setSnooze, toast } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { settingsState } from './settings/open.ts';
import { t } from '../i18n/index.ts';

// Twist's sidebar snooze trigger is a crescent moon; while snoozed it fills.
function Moon({ filled }: { filled: boolean }) {
  return (
    <svg className="icon snooze-moon" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19.5 14.2A7.8 7.8 0 0 1 9.8 4.5a7.8 7.8 0 1 0 9.7 9.7z" />
    </svg>
  );
}

// Twist's snooze menu: a title, then 1, 4 or 8 hours (or, while snoozed, the end time and Turn off snooze), then the settings.
const MENU_HOURS: { hours: number; icon: 'coffee' | 'clock' | 'sun' }[] = [{ hours: 1, icon: 'coffee' }, { hours: 4, icon: 'clock' }, { hours: 8, icon: 'sun' }];

export function snoozeEntries(until: number | null | undefined, nowSec: number, ops: { snooze: (hours: number) => void; off: () => void; dnd: () => void; notifications: () => void }): MenuEntry[] {
  const on = isSnoozed(until, nowSec);
  return [
    ...(on
      ? [{ heading: snoozedUntil(until!) }, { label: SNOOZE_TEXT.turnOff, icon: 'close' as const, destructive: true, onSelect: ops.off }]
      : [{ heading: SNOOZE_TEXT.title }, ...MENU_HOURS.map((h) => ({ label: SNOOZE_TEXT.hour(h.hours), icon: h.icon, onSelect: () => ops.snooze(h.hours) }))]),
    { separator: true as const },
    { label: SNOOZE_TEXT.dndSettings, icon: 'moon' as const, onSelect: ops.dnd },
    { label: SNOOZE_TEXT.notificationSettings, icon: 'bell' as const, onSelect: ops.notifications },
  ];
}

// row: a full-width row with its label, for the phone You page.
export function SnoozeMenu({ row }: { row?: boolean } = {}) {
  const until = useStore((s) => s.me?.snoozeUntil);
  const navigate = useNavigate();
  const nowSec = Math.floor(Date.now() / 1000);
  const on = isSnoozed(until, nowSec);
  return (
    <Menu
      label={row ? (on ? snoozedUntil(until!) : SNOOZE_TEXT.title) : SNOOZE_TEXT.tooltip}
      tour={row ? undefined : 'snooze'}
      triggerClassName={row ? 'menu-item you-row' + (on ? ' is-on' : '') : 'icon-btn snooze-btn' + (on ? ' is-on' : '')}
      align="start"
      trigger={row ? <><Moon filled={on} /><span className="ws-menu-name">{SNOOZE_TEXT.title}</span>{on && <span className="you-row-note">{snoozedUntil(until!)}</span>}</> : <Moon filled={on} />}
      items={snoozeEntries(until, nowSec, {
        snooze: (h) => {
          const at = snoozeUntilFor(h, Math.floor(Date.now() / 1000));
          void setSnooze(at).then((ok) => ok && toast({ message: snoozedUntil(at), actionLabel: t('snoozeMenu.undo'), action: () => void clearSnooze() }));
        },
        off: () => void clearSnooze(),
        dnd: () => navigate('/settings/dnd', { state: settingsState() }),
        notifications: () => navigate('/settings/notifications', { state: settingsState() }),
      })}
    />
  );
}
