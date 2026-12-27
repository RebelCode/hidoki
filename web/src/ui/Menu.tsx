import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon.tsx';
import { sequenceSeparator } from '../lib/hotkeys.ts';
import { useBackClose } from '../lib/backStack.ts';

export interface MenuItem {
  label: string;
  // Stable handle for hotkeys, so they don't depend on the translated label.
  id?: string;
  onSelect: () => void;
  icon?: IconName;
  destructive?: boolean;
  disabled?: boolean;
  shortcut?: string;
  checked?: boolean;
  // One choice of several (a radio group): read as menuitemradio, ticked when checked.
  radio?: boolean;
  // Opens a nested menu of these choices instead of selecting (ArrowRight or a click opens it).
  submenu?: MenuItem[];
}

export interface MenuSeparator {
  separator: true;
}

// A muted bold title inside a menu (Twist's "Snooze notifications").
export interface MenuHeading {
  heading: string;
}

export type MenuEntry = MenuItem | MenuSeparator | MenuHeading;

const isSeparator = (e: MenuEntry): e is MenuSeparator => 'separator' in e;
const ITEM_ROLES = '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled), [role="menuitemradio"]:not(:disabled)';
const roleOf = (item: MenuItem) => (item.checked === undefined || item.submenu ? 'menuitem' : item.radio ? 'menuitemradio' : 'menuitemcheckbox');
const isHeading = (e: MenuEntry): e is MenuHeading => 'heading' in e;

// A shortcut as Twist's menus show it: each key a chip, "then" between the keys of a sequence.
export function MenuKeys({ keys }: { keys?: string }) {
  if (!keys) return null;
  return <kbd className="menu-entry-kbd">{keys.split(' ').map((k, i) => (k === sequenceSeparator() ? <span key={i}>{k}</span> : <kbd key={i}>{k}</kbd>))}</kbd>;
}

function Dots() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="4.5" cy="12" r="1.9" />
      <circle cx="12" cy="12" r="1.9" />
      <circle cx="19.5" cy="12" r="1.9" />
    </svg>
  );
}

export interface MenuProps {
  label: string;
  items: MenuEntry[];
  trigger?: ReactNode;
  triggerClassName?: string;
  // 'left-end': beside the trigger on its left, bottoms aligned, or tops aligned when it can't fit above (Twist's thread row menu).
  // 'right-start': beside the trigger on its right, tops aligned (Twist's sidebar channel menu).
  align?: 'start' | 'end' | 'left-end' | 'right-start';
  onOpenChange?: (open: boolean) => void;
  // Opens the menu each time it changes, for a long-press on the row the menu belongs to.
  openKey?: number;
  // Names the trigger for the first-run tour (data-tour).
  tour?: string;
}

export function Menu({ label, items, trigger, triggerClassName = 'icon-btn', align = 'end', onOpenChange, openKey, tour }: MenuProps) {
  const [open, setOpenState] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  // The open submenu: which entry it belongs to, where it sits, and whether to focus its first choice.
  const [sub, setSub] = useState<{ index: number; left: number; top: number; focus: boolean } | null>(null);
  const startAt = useRef<'first' | 'last'>('first');
  const typed = useRef({ text: '', at: 0 });
  const id = useId();

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    if (!next) {
      setPos(null);
      setSub(null);
    }
    onOpenChange?.(next);
  }, [onOpenChange]);

  useEffect(() => {
    if (!openKey) return;
    startAt.current = 'first';
    setOpen(true);
  }, [openKey, setOpen]);

  const entries = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>(ITEM_ROLES) ?? []);
  const subEntries = () => Array.from(subRef.current?.querySelectorAll<HTMLButtonElement>(ITEM_ROLES) ?? []);

  // Beside its entry, on the right, or on the left when there's no room, kept inside the window.
  const openSub = (index: number, button: HTMLElement, focus: boolean) => {
    const r = button.getBoundingClientRect();
    const w = Math.min(280, innerWidth - 16);
    const left = r.right + w + 8 <= innerWidth ? r.right : Math.max(8, r.left - w);
    setSub({ index, left, top: r.top - 6, focus });
  };

  useLayoutEffect(() => {
    const m = subRef.current;
    if (!sub || !m) return;
    const top = Math.max(8, Math.min(sub.top, innerHeight - m.offsetHeight - 8));
    if (top !== sub.top) setSub({ ...sub, top });
    else if (sub.focus) {
      const list = subEntries();
      (list.find((b) => b.getAttribute('aria-checked') === 'true') ?? list[0])?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub]);

  useLayoutEffect(() => {
    if (!open) return;
    const t = triggerRef.current;
    const m = menuRef.current;
    if (!t || !m) return;
    const r = t.getBoundingClientRect();
    const w = m.offsetWidth;
    const h = m.offsetHeight;
    const gap = 4;
    const pad = 8;
    let left = align === 'left-end' ? r.left - gap - w : align === 'right-start' ? r.right + gap : align === 'end' ? r.right - w : r.left;
    left = Math.max(pad, Math.min(left, innerWidth - w - pad));
    let top = align === 'left-end' ? (r.bottom - h >= pad ? r.bottom - h : r.top) : align === 'right-start' ? r.top : r.bottom + gap;
    if (align !== 'left-end' && align !== 'right-start' && top + h > innerHeight - pad && r.top - gap - h >= pad) top = r.top - gap - h;
    top = Math.max(pad, Math.min(top, innerHeight - h - pad));
    setPos({ left, top });
  }, [open, align, items.length]);

  useEffect(() => {
    if (!open || !pos) return;
    const list = entries();
    (startAt.current === 'last' ? list.at(-1) : list[0])?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pos !== null]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!menuRef.current?.contains(n) && !subRef.current?.contains(n) && !triggerRef.current?.contains(n)) setOpen(false);
    };
    const openedAt = Date.now();
    const onScroll = (e: Event) => {
      if (Date.now() - openedAt < 250) return;
      if (!menuRef.current?.contains(e.target as Node) && !subRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [open, setOpen]);

  const closeAndRestore = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };
  useBackClose(open, closeAndRestore);

  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      startAt.current = e.key === 'ArrowUp' ? 'last' : 'first';
      setOpen(true);
    }
  };

  const onMenuKey = (e: KeyboardEvent) => {
    const list = entries();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => {
      e.preventDefault();
      list[(n + list.length) % list.length]?.focus({ preventScroll: true });
    };
    const current = i < 0 ? undefined : list[i];
    if (e.key === 'ArrowRight' && current?.getAttribute('aria-haspopup') === 'menu') {
      e.preventDefault();
      current.click();
      return;
    }
    if (sub && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) setSub(null);
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i < 0 ? -1 : i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(-1);
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAndRestore();
    } else if (e.key === 'Tab') setOpen(false);
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && e.key !== ' ') {
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase(), at: now };
      const q = typed.current.text;
      const hit = [...list.slice(i + 1), ...list.slice(0, i + 1)].find((b) => b.textContent?.trim().toLowerCase().startsWith(q));
      if (hit) {
        e.preventDefault();
        hit.focus({ preventScroll: true });
      }
    }
  };

  const select = (item: MenuItem) => {
    if (item.disabled) return;
    closeAndRestore();
    item.onSelect();
  };

  const closeSub = () => {
    const index = sub?.index;
    setSub(null);
    if (index !== undefined) menuRef.current?.querySelector<HTMLButtonElement>(`[data-sub="${index}"]`)?.focus({ preventScroll: true });
  };

  useBackClose(open && !!sub, closeSub);

  const onSubKey = (e: KeyboardEvent) => {
    const list = subEntries();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => {
      e.preventDefault();
      list[(n + list.length) % list.length]?.focus({ preventScroll: true });
    };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i < 0 ? -1 : i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(-1);
    else if (e.key === 'ArrowLeft' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSub();
    } else if (e.key === 'Tab') setOpen(false);
  };

  const subItems = sub ? (items[sub.index] as MenuItem | undefined)?.submenu : undefined;

  return (
    <div className="anchor menu-anchor">
      <button
        ref={triggerRef}
        type="button"
        data-popover-trigger
        data-tour={tour}
        className={triggerClassName}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          startAt.current = 'first';
          setOpen(!open);
        }}
        onKeyDown={onTriggerKey}
      >
        {trigger ?? <Dots />}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={id}
          className="menu"
          role="menu"
          aria-label={label}
          style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
          onKeyDown={onMenuKey}
        >
          {items.map((entry, n) =>
            isSeparator(entry) ? (
              <div key={'s' + n} className="menu-sep" role="separator" />
            ) : isHeading(entry) ? (
              <h3 key={'h' + n} className="menu-heading" role="presentation">{entry.heading}</h3>
            ) : entry.submenu ? (
              <button
                key={entry.label}
                type="button"
                data-action={entry.id}
                data-sub={n}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={sub?.index === n}
                tabIndex={-1}
                disabled={entry.disabled}
                className="menu-entry menu-entry-sub"
                onClick={(e) => (sub?.index === n ? closeSub() : openSub(n, e.currentTarget, true))}
                onPointerEnter={(e) => { if (e.pointerType === 'mouse' && sub?.index !== n) openSub(n, e.currentTarget, false); }}
              >
                {entry.icon && <Icon name={entry.icon} />}
                <span className="menu-entry-label">{entry.label}</span>
                <Icon name="chevron" />
              </button>
            ) : (
              <button
                key={entry.label}
                type="button"
                data-action={entry.id}
                role={roleOf(entry)}
                aria-checked={entry.checked}
                tabIndex={-1}
                disabled={entry.disabled}
                className={'menu-entry' + (entry.destructive ? ' is-destructive' : '')}
                onClick={() => select(entry)}
                onPointerEnter={(e) => { if (e.pointerType === 'mouse' && sub) setSub(null); }}
              >
                {entry.icon && <Icon name={entry.icon} />}
                <span className="menu-entry-label">{entry.label}</span>
                <MenuKeys keys={entry.shortcut} />
              </button>
            ),
          )}
        </div>
      )}
      {open && sub && subItems && (
        <div
          ref={subRef}
          className="menu menu-sub"
          role="menu"
          aria-label={(items[sub.index] as MenuItem).label}
          style={{ left: sub.left, top: sub.top }}
          onKeyDown={onSubKey}
        >
          {subItems.map((item) => (
            <button
              key={item.label}
              type="button"
              data-action={item.id}
              role={roleOf(item)}
              aria-checked={item.checked}
              tabIndex={-1}
              disabled={item.disabled}
              className="menu-entry"
              onClick={() => select(item)}
            >
              {item.icon && <Icon name={item.icon} />}
              <span className="menu-entry-label">{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
