import { useRef, useState } from 'react';
import { t as tr } from '../i18n/index.ts';
import { Icon } from './Icon.tsx';
import { Menu, type MenuEntry, type MenuItem } from './Menu.tsx';
import { PHONE_QUERY } from '../views/tabs.ts';
import { useMediaQuery } from './useLongPress.ts';
import { useSheet } from './useSheet.ts';

// A pill in the new-thread form ("Template ▾", "Repeat ▾"): a menu button whose name says its
// value. A popup menu on desktop; a bottom sheet at phone width, like Send later's.

export interface PillMenuProps {
  // What the pill shows ("Repeat: Every Monday 9:00") and its accessible name ("Repeat, every Monday 9:00").
  text: string;
  label: string;
  // The sheet's heading at phone width.
  title: string;
  items: MenuEntry[];
  active?: boolean;
}

const isItem = (e: MenuEntry): e is MenuItem => 'onSelect' in e;

function Pill({ text }: { text: string }) {
  return (
    <>
      <span className="newthread-pill-text">{text}</span>
      <Icon name="chevronDown" />
    </>
  );
}

export function PillMenu(p: PillMenuProps) {
  const phone = useMediaQuery(PHONE_QUERY);
  const className = 'newthread-pill' + (p.active ? ' is-set' : '');
  if (!phone) return <Menu label={p.label} items={p.items} align="start" triggerClassName={className} trigger={<Pill text={p.text} />} />;
  return <PillSheet {...p} className={className} />;
}

function PillSheet(p: PillMenuProps & { className: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { dismiss, dialogProps } = useSheet({ open, onClose: () => setOpen(false), returnFocus: trigger });
  return (
    <>
      <button ref={trigger} type="button" className={p.className} aria-label={p.label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>
        <Pill text={p.text} />
      </button>
      <dialog {...dialogProps} className="later-sheet pill-sheet" aria-label={p.title}>
        {open && (
          <div className="later-sheet-inner" role="menu" aria-label={p.title}>
            <h2 className="later-sheet-title">{p.title}</h2>
            {p.items.map((e, i) => (isItem(e) ? (
              <button key={i} type="button" role="menuitem" className="later-row" disabled={e.disabled} aria-checked={e.checked} onClick={() => dismiss(e.onSelect)}>
                <span>{e.label}</span>
                {e.checked && <Icon name="check" />}
              </button>
            ) : 'separator' in e ? <hr key={i} className="pill-sheet-sep" /> : <h3 key={i} className="menu-heading">{e.heading}</h3>))}
            <button type="button" className="btn btn-ghost later-sheet-cancel" onClick={() => dismiss()}>{tr('ui.repeat.cancel')}</button>
          </div>
        )}
      </dialog>
    </>
  );
}
