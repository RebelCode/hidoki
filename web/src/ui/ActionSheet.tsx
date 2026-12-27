import { useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react';
import type { Id, ReactionTarget, Reactions } from '../api/types.ts';
import { atReactionLimit, loadEmojiUse, quickReactions, recordEmojiUse } from '../lib/emoji.ts';
import { readOnlyMessage } from '../lib/billing.ts';
import { toggleReaction } from '../store/actions.ts';
import { useReadOnly } from '../store/billing.ts';
import { useStore } from '../store/store.ts';
import { EmojiPicker } from './EmojiPicker.tsx';
import { Icon } from './Icon.tsx';
import type { MenuEntry, MenuItem } from './Menu.tsx';
import { useSheet } from './useSheet.ts';
import { t } from '../i18n/index.ts';

export interface SheetReactions {
  target: ReactionTarget;
  id: Id;
  reactions: Reactions;
}

export interface ActionSheetProps {
  open: boolean;
  // Names the sheet for screen readers: "Comment actions", "Message actions".
  label: string;
  // A one-line heading on top of the sheet, such as the thread's title.
  title?: ReactNode;
  // Content between the heading and the items, such as a channel's details.
  children?: ReactNode;
  entries: MenuEntry[];
  // Shows the quick reactions row on top.
  reactions?: SheetReactions;
  // A muted line under the items, such as who was notified.
  footer?: ReactNode;
  // Where focus goes back to once the sheet closes.
  returnFocus?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

const isItem = (e: MenuEntry): e is MenuItem => !('separator' in e) && !('heading' in e);

// The quick reactions row: six emoji and "Add a reaction". Tapping a pressed one removes your reaction.
export function QuickReactions({ target, id, reactions, onPicked, onMore }: SheetReactions & { onPicked: () => void; onMore: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const readOnly = useReadOnly();
  const emoji = useMemo(() => quickReactions(loadEmojiUse()), []);
  return (
    <>
      <div className="sheet-reactions" role="group" aria-label={t('ui.post.addAReaction')}>
        {emoji.map((e) => {
          const mine = meId !== undefined && !!reactions[e]?.includes(meId);
          return (
            <button
              key={e}
              type="button"
              className="sheet-emoji"
              aria-pressed={mine}
              aria-label={t('sheet.reactWith', { name: e })}
              disabled={readOnly || (!mine && atReactionLimit(reactions, e))}
              onClick={() => {
                if (!mine) recordEmojiUse(e);
                void toggleReaction(target, id, e);
                onPicked();
              }}
            >
              {e}
            </button>
          );
        })}
        <button type="button" className="sheet-emoji sheet-emoji-more" aria-label={t('ui.post.addAReaction')} disabled={readOnly} onClick={onMore}>
          <Icon name="smilePlus" />
        </button>
      </div>
      {readOnly && <p className="sheet-note">{readOnlyMessage()}</p>}
    </>
  );
}

// A bottom sheet for an item's actions on phones: an optional reactions row, then the same entries as its ⋯ menu.
export function ActionSheet({ open, label, title, children, entries, reactions, footer, returnFocus, onClose }: ActionSheetProps) {
  const [picking, setPicking] = useState(false);
  const { dismiss, dialogProps } = useSheet({ open, onClose, returnFocus });
  useEffect(() => {
    if (open) setPicking(false);
  }, [open]);

  return (
    <dialog {...dialogProps} className="sheet" aria-label={label}>
      {open && (
        <div className="sheet-inner">
          {picking && reactions ? (
            <div className="sheet-picker">
              <EmojiPicker
                seedRecent
                canPick={(emoji) => !atReactionLimit(reactions.reactions, emoji)}
                onPick={(emoji) => {
                  void toggleReaction(reactions.target, reactions.id, emoji);
                  dismiss();
                }}
              />
            </div>
          ) : (
            <>
              {title && <h2 className="sheet-title">{title}</h2>}
              {children && <div className="sheet-body">{children}</div>}
              {reactions && <QuickReactions {...reactions} onPicked={() => dismiss()} onMore={() => setPicking(true)} />}
              <div className="sheet-menu" role="menu" aria-label={label}>
                {entries.map((entry, n) =>
                  'separator' in entry ? (
                    <div key={'s' + n} className="menu-sep" role="separator" />
                  ) : 'heading' in entry ? (
                    <h3 key={'h' + n} className="menu-heading" role="presentation">{entry.heading}</h3>
                  ) : (
                    <button
                      key={entry.label}
                      type="button"
                      data-action={entry.id}
                      role={entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                      aria-checked={entry.checked}
                      disabled={entry.disabled}
                      className={'menu-entry' + (entry.destructive ? ' is-destructive' : '')}
                      onClick={() => isItem(entry) && !entry.disabled && dismiss(entry.onSelect)}
                    >
                      {entry.icon && <Icon name={entry.icon} />}
                      <span className="menu-entry-label">{entry.label}</span>
                    </button>
                  ),
                )}
              </div>
              {footer && <p className="sheet-note">{footer}</p>}
            </>
          )}
        </div>
      )}
    </dialog>
  );
}
