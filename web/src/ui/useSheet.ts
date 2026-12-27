import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject, type SyntheticEvent } from 'react';
import { useBackClose } from '../lib/backStack.ts';

export interface SheetOptions {
  open: boolean;
  onClose: () => void;
  // Where focus goes back to once the sheet closes.
  returnFocus?: RefObject<HTMLElement | null>;
}

const ITEMS = '[role="menuitem"]:not(:disabled)';

// What every phone bottom sheet shares: a modal <dialog> that traps focus, closes on Esc, on a tap
// outside it and on Android's Back, and moves between its items with the arrow keys.
// Spread dialogProps on the <dialog>. dismiss() closes it, then runs the action a row stands for.
export function useSheet({ open, onClose, returnFocus }: SheetOptions) {
  const ref = useRef<HTMLDialogElement>(null);
  // The finger that long-pressed is still down when the sheet opens. The click its release sends lands on
  // whatever slid in under it, so clicks count only after a new press in the sheet.
  const pressed = useRef(false);
  const closing = useRef(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!open) {
      if (d.open) d.close();
      return;
    }
    closing.current = false;
    pressed.current = false;
    if (!d.open) d.showModal();
    d.querySelector<HTMLElement>(ITEMS)?.focus({ preventScroll: true });
  }, [open]);

  const dismiss = (action?: () => void) => {
    if (closing.current) return;
    closing.current = true;
    ref.current?.close();
    onClose();
    returnFocus?.current?.focus({ preventScroll: true });
    // After the sheet has gone, so a dialog the action opens (Delete, Report) stacks on the page, not on the sheet.
    if (action) setTimeout(action, 0);
  };
  useBackClose(open, () => dismiss());

  const dialogProps = {
    ref,
    onCancel: (e: SyntheticEvent) => {
      // Cancelling a file picker inside bubbles a cancel up to here.
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      e.stopPropagation();
      dismiss();
    },
    onPointerDownCapture: () => {
      pressed.current = true;
    },
    onClickCapture: (e: MouseEvent) => {
      // detail is 0 for a click from the keyboard or a screen reader: always let those through.
      if (pressed.current || e.detail === 0) return;
      e.preventDefault();
      e.stopPropagation();
    },
    // The dimmed area is the dialog's backdrop: a click outside the sheet's box lands on the dialog itself.
    onClick: (e: MouseEvent) => {
      const d = ref.current;
      if (!d || e.target !== d) return;
      const r = d.getBoundingClientRect();
      if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) dismiss();
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      // A date or time field uses the arrow keys itself.
      if ((e.target as Element).closest('input, select, textarea')) return;
      const list = Array.from(ref.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []);
      if (!list.length) return;
      e.preventDefault();
      const i = list.indexOf(document.activeElement as HTMLElement);
      list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
    },
  };
  return { dismiss, dialogProps };
}
