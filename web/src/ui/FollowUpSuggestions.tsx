import { useEffect, useRef, type KeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { Id } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { focusComposer } from '../lib/composerBus.ts';
import { suggestionParts } from '../lib/followUps.ts';
import { createSuggestion, dismissSuggestions, needsForm, editSuggestion, retrySuggestions, skipSuggestion, undoSuggestion } from '../store/followUpSuggestions.ts';
import type { SuggestionError, SuggestionRow, SuggestionsCard } from '../store/state.ts';
import { getState, useStore } from '../store/store.ts';
import { Icon } from './Icon.tsx';

// "Suggested follow-ups": what the AI found in a thread or conversation, for the person who asked.
// Each row is created only when they choose Create (or Edit, then save); Skip drops it. The card sits
// above the composer and only this person sees it.

export interface SuggestionsPlace {
  channelId?: Id;
  conversationId?: Id;
}

const ERROR_TEXT: Record<SuggestionError, () => string> = {
  limit: () => t('followUps.suggest.limit'),
  busy: () => t('followUps.suggest.busy'),
  failed: () => t('followUps.suggest.failed'),
  offline: () => t('followUps.suggest.offline'),
  noModel: () => t('followUps.suggest.noModel'),
  aiOff: () => t('lib.ai.off'),
  noAccess: () => t('followUps.suggest.noAccessThread'),
};
// Errors where asking again can help.
const RETRY = new Set<SuggestionError>(['busy', 'failed', 'offline']);

export function errorText(card: Pick<SuggestionsCard, 'place'>, kind: SuggestionError): string {
  if (kind === 'noAccess') return card.place === 'thread' ? t('followUps.suggest.noAccessThread') : t('followUps.suggest.noAccessConversation');
  return ERROR_TEXT[kind]();
}

// What the screen reader hears once results arrive.
export function announcement(card: SuggestionsCard): string {
  if (card.status !== 'ready' || card.found === null) return '';
  return card.found ? t('followUps.suggest.found', { count: card.found }) : t('followUps.suggest.noneFound');
}

export function FollowUpSuggestions({ cardKey, place, composerKey }: { cardKey: string; place: SuggestionsPlace; composerKey: string }) {
  const card = useStore((s) => s.followUpSuggestions[cardKey]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const navigate = useNavigate();
  const location = useLocation();
  const root = useRef<HTMLElement>(null);
  const pendingFocus = useRef<number | null>(null);

  // After Create or Skip, focus goes to the next row's Create, or to the composer once the card is gone.
  useEffect(() => {
    const i = pendingFocus.current;
    // Wait while a Create is still on its way.
    if (i === null || card?.rows.some((r) => r.status === 'creating')) return;
    pendingFocus.current = null;
    const next = root.current?.querySelectorAll<HTMLButtonElement>('[data-suggest-create]');
    const target = next?.[Math.min(i, next.length - 1)];
    if (target) target.focus();
    else focusComposer(composerKey);
  });

  if (!card) return null;
  const threadCard = card.place === 'thread';
  const authorOf = (row: SuggestionRow): Id | null => {
    const s = getState();
    if (row.source.type === 'thread') return s.threads[row.source.id]?.creator ?? null;
    const lists: { items: { id: Id; creator?: Id | null }[] }[] = Object.values(row.source.type === 'comment' ? s.comments : s.messages);
    for (const list of lists) {
      const p = list.items.find((x) => x.id === row.source.id);
      if (p) return p.creator ?? null;
    }
    return null;
  };
  const where = (row: SuggestionRow) => ({ ...place, author: authorOf(row) });
  const close = () => {
    dismissSuggestions(cardKey);
    focusComposer(composerKey);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const indexOf = (row: SuggestionRow) => card.rows.filter((r) => r.status !== 'created').findIndex((r) => r.key === row.key);
  const jump = (row: SuggestionRow) => {
    if (row.source.type === 'thread') {
      document.getElementById('c0')?.scrollIntoView({ block: 'start' });
      return;
    }
    const hash = (row.source.type === 'comment' ? '#c' : '#m') + row.source.id;
    void navigate({ pathname: location.pathname, search: location.search, hash }, { replace: true });
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'center' });
  };

  return (
    <section ref={root} className="followup-suggestions" aria-label={t('followUps.suggest.title')} onKeyDown={onKey}>
      <header className="fus-head">
        <h2 className="fus-title">{t('followUps.suggest.title')}</h2>
        <span className="fus-note">{t('followUps.suggest.note')}</span>
        <button type="button" className="icon-btn fus-close" aria-label={t('followUps.suggest.dismiss')} title={t('followUps.suggest.dismiss')} onClick={close}>
          <Icon name="close" />
        </button>
      </header>
      <p className="visually-hidden" role="status" aria-live="polite">{announcement(card)}</p>
      {card.status === 'loading' && (
        <div className="fus-state">
          <span className="part-spinner" aria-hidden="true" />
          <span>{threadCard ? t('followUps.suggest.readingThread') : t('followUps.suggest.readingConversation')}</span>
          <button type="button" className="btn btn-s" onClick={close}>{t('followUps.suggest.cancel')}</button>
        </div>
      )}
      {card.status === 'error' && card.error && (
        <div className="fus-state" role="alert">
          <span>{errorText(card, card.error)}</span>
          {RETRY.has(card.error) && <button type="button" className="btn btn-s" onClick={() => retrySuggestions(cardKey)}>{t('followUps.suggest.tryAgain')}</button>}
        </div>
      )}
      {card.status === 'ready' && card.found === 0 && (
        <p className="fus-state">{threadCard ? t('followUps.suggest.emptyThread') : t('followUps.suggest.emptyConversation')}</p>
      )}
      {card.rows.length > 0 && (
        <ul className="fus-list">
          {card.rows.map((row) => {
            if (row.status === 'created' && row.created) {
              const p = suggestionParts({ assigneeId: row.created.assigneeId, dueDate: row.created.dueOn, quote: '' }, { users, meId });
              return (
                <li key={row.key} className="fus-row is-created" role="group" aria-label={row.text}>
                  <p className="fus-done">{[t('followUps.suggest.created'), p.who, p.due].join(' · ')}</p>
                  <button type="button" className="link-btn" onClick={() => void undoSuggestion(cardKey, row.key)}>{t('followUps.suggest.undo')}</button>
                </li>
              );
            }
            const p = suggestionParts(row, { users, meId });
            const busy = row.status === 'creating';
            const rowError = row.sourceGone ? t('followUps.suggest.sourceDeleted') : row.error === 'noAccess' ? errorText(card, 'noAccess') : row.error;
            return (
              <li key={row.key} className="fus-row" role="group" aria-label={row.text}>
                <div className="fus-text">
                  <p className="fus-what">{row.text}</p>
                  <p className="fus-meta">
                    {p.who} · {p.due} · <button type="button" className="fus-quote" onClick={() => jump(row)}>{p.from}</button>
                  </p>
                  {rowError && <p className="field-error" role="alert">{rowError}</p>}
                </div>
                <div className="fus-actions">
                  <button
                    type="button"
                    className="btn btn-s btn-primary fus-create"
                    data-suggest-create=""
                    disabled={busy || row.sourceGone}
                    aria-label={t('followUps.suggest.createLabel', { text: row.text })}
                    onClick={() => {
                      // A row that opens the form keeps focus there; the dialog hands it back on close.
                      if (!needsForm(row)) pendingFocus.current = indexOf(row);
                      void createSuggestion(cardKey, row.key, where(row));
                    }}
                  >
                    {t('followUps.suggest.create')}
                  </button>
                  {!row.sourceGone && (
                    <button type="button" className="link-btn fus-edit" disabled={busy} aria-label={t('followUps.suggest.editLabel', { text: row.text })} onClick={() => editSuggestion(cardKey, row.key, where(row))}>
                      {t('followUps.suggest.edit')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-s fus-skip"
                    disabled={busy}
                    aria-label={t('followUps.suggest.skipLabel', { text: row.text })}
                    onClick={() => {
                      pendingFocus.current = indexOf(row);
                      skipSuggestion(cardKey, row.key);
                    }}
                  >
                    {t('followUps.suggest.skip')}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
