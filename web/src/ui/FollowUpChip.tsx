import { useState } from 'react';
import type { FollowUp, FollowUpTargetType, Id } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { canChange, canComplete, chipText, followUpsOn } from '../lib/followUps.ts';
import { localDay } from '../lib/laterTimes.ts';
import { completeFollowUp, removeFollowUp } from '../store/followUps.ts';
import { useStore } from '../store/store.ts';
import { openFollowUpDialog } from './followUpBus.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { Icon } from './Icon.tsx';
import { Menu, type MenuEntry } from './Menu.tsx';

// The follow-ups under a post, one chip each, above its reactions: "Hana Sato · due Fri 27 Dec · open"
// and a Mark complete button. The assignee, the person who asked and admins can click the chip for
// its menu; everyone else sees the chip alone.

export function FollowUpChips({ target, id, initial }: { target: FollowUpTargetType; id: Id; initial?: FollowUp[] }) {
  const pool = useStore((s) => s.followUps);
  const list = followUpsOn(initial, pool, target, id);
  if (!list.length || id <= 0) return null;
  return (
    <div className="followup-chips">
      {list.map((f) => <FollowUpChip key={f.id} f={f} />)}
    </div>
  );
}

export function followUpMenu(f: FollowUp, o: { meId?: Id; admin: boolean; onRemove: () => void }): MenuEntry[] {
  const done = f.state === 'done';
  const items: MenuEntry[] = [];
  if (canComplete(f, o.meId, o.admin)) {
    items.push({ label: done ? t('followUps.reopen') : t('followUps.markComplete'), icon: done ? 'undo' : 'doneCircle', onSelect: () => void completeFollowUp(f, !done) });
  }
  if (canChange(f, o.meId, o.admin)) {
    items.push(
      { label: t('followUps.changeDue'), icon: 'clock', onSelect: () => openFollowUpDialog({ mode: 'due', followUp: f }) },
      { label: t('followUps.reassign'), icon: 'user', onSelect: () => openFollowUpDialog({ mode: 'reassign', followUp: f }) },
      { separator: true },
      { label: t('followUps.remove'), icon: 'bin', onSelect: o.onRemove },
    );
  }
  return items;
}

export function FollowUpChip({ f }: { f: FollowUp }) {
  const meId = useStore((s) => s.me?.id);
  const users = useStore((s) => s.users);
  const admin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const [confirm, setConfirm] = useState(false);
  const c = chipText(f, { users, meId, today: localDay(Date.now() / 1000) });
  const menu = followUpMenu(f, { meId, admin, onRemove: () => setConfirm(true) });
  const text = (
    <>
      <Icon name={c.done ? 'doneCircleFilled' : 'doneCircle'} />
      <span className="followup-chip-text">
        <span className="followup-chip-name">{c.name}</span>
        {c.note && <> · <span className="followup-chip-note">{c.note}</span></>}
        {c.due && <> · {c.overdue ? <span className="followup-chip-due is-overdue">{c.due}</span> : <span className="followup-chip-due">{c.due}</span>}</>}
        {c.state && <> · {c.state}</>}
        {c.warning && <> · <span className="followup-chip-warning">{c.warning}</span></>}
      </span>
    </>
  );
  return (
    <div className={'followup-chip' + (c.done ? ' is-done' : '')} role="group" aria-label={c.label}>
      {menu.length
        ? <Menu label={t('followUps.actions')} items={menu} trigger={text} triggerClassName="followup-chip-main" align="start" />
        : <span className="followup-chip-main">{text}</span>}
      {canComplete(f, meId, admin) && (
        <button type="button" className="followup-chip-btn link-btn" onClick={() => void completeFollowUp(f, !c.done)}>
          {c.done ? t('followUps.reopen') : t('followUps.markComplete')}
        </button>
      )}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} title={t('followUps.removeTitle')} confirmLabel={t('followUps.removeConfirm')} destructive
        onConfirm={async () => void (await removeFollowUp(f))} />
    </div>
  );
}
