import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Id } from '../api/types.ts';
import { errorMessage, startConversation } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import { conversationTitle, isGroup, otherLabel } from './ConversationDialogs.tsx';
import { t } from '../i18n/index.ts';

export function sameMembers(a: Id[], b: Id[]): boolean {
  const x = [...new Set(a)].sort((p, q) => p - q);
  const y = [...new Set(b)].sort((p, q) => p - q);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export function NewMessageDialog({ open, onClose, ws }: { open: boolean; onClose: () => void; ws: Id }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const conversations = useStore((s) => s.conversations);
  const listIds = useStore((s) => s.conversationList.ids);
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Id[]>([]);
  const [chosen, setChosen] = useState<Id | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [active, setActive] = useState(0);
  const moved = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      searchRef.current?.focus();
      setActive(0);
      moved.current = false;
      setQ('');
      setPicked([]);
      setChosen(null);
      setError('');
    }
  }, [open]);

  const needle = q.trim().toLowerCase();
  const directory = useMemo(
    () => Object.values(users).filter((u) => !u.removed && (!needle || u.name.toLowerCase().includes(needle))).sort((a, b) => (a.id === meId ? -1 : b.id === meId ? 1 : a.name.localeCompare(b.name))),
    [users, needle, meId],
  );
  const recents = useMemo(
    () => listIds.map((id) => conversations[id]).filter((c) => c && !c.archived && (!needle || conversationTitle(c, users, meId).toLowerCase().includes(needle))).slice(0, 5),
    [listIds, conversations, users, meId, needle],
  );

  // Keyboard selection runs over the directory first, then the recent messages, and starts on the first row.
  const rowCount = directory.length + recents.length;
  const current = Math.min(active, Math.max(rowCount - 1, 0));
  useEffect(() => {
    // Scroll only the list: scrollIntoView would also scroll the dialog and slide the list under the search field.
    const row = document.getElementById('newmsg-row-' + current);
    const list = document.getElementById('newmsg-lists');
    if (!row || !list) return;
    const first = current === 0 || current === directory.length;
    const top = (first ? row.closest('section')?.getBoundingClientRect().top : undefined) ?? row.getBoundingClientRect().top;
    const { top: listTop, bottom: listBottom } = list.getBoundingClientRect();
    if (top < listTop) list.scrollTop -= listTop - top;
    else if (row.getBoundingClientRect().bottom > listBottom) list.scrollTop += row.getBoundingClientRect().bottom - listBottom;
  }, [current, directory.length]);

  const onlyMe = picked.length === 1 && picked[0] === meId;
  const others = picked.filter((id) => id !== meId);
  const full = onlyMe ? [meId!] : [...others, ...(meId !== undefined ? [meId] : [])];
  const existing = chosen ?? listIds.find((id) => {
    const c = conversations[id];
    return c && !c.title && sameMembers(c.userIds, full);
  }) ?? null;
  const bot = others.length > 1 ? others.find((id) => users[id]?.bot) : undefined;

  const toggle = (id: Id, on: boolean) => {
    setChosen(null);
    setPicked((p) => (on ? [...p, id] : p.filter((x) => x !== id)));
  };

  const activate = () => {
    if (current < directory.length) {
      const u = directory[current];
      toggle(u.id, !picked.includes(u.id));
      setQ('');
    } else {
      const c = recents[current - directory.length];
      if (c) {
        onClose();
        navigate('/w/' + ws + '/msg/' + c.id);
      }
    }
    moved.current = false;
  };

  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rowCount) return;
      e.preventDefault();
      moved.current = true;
      setActive((e.key === 'ArrowDown' ? current + 1 : current - 1 + rowCount) % rowCount);
    } else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && rowCount && (!picked.length || moved.current || needle)) {
      e.preventDefault();
      activate();
    }
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const id = chosen ?? (await startConversation(full)).id;
      onClose();
      navigate('/w/' + ws + '/msg/' + id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={t('newMessageDialog.newMessage')} className="dialog-newmsg">
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        if (picked.length && !bot) void submit();
      }}>
        <p className="dialog-sub">{t('newMessageDialog.messageWithOneMember')}</p>
        {picked.length > 0 && (
          <ul className="chips" aria-label={t('newMessageDialog.selectedPeople')}>
            {picked.map((id) => (
              <li key={id} className="chip">
                <Avatar user={users[id]} size="s" />
                <span>{id === meId ? t('newMessageDialog.me') : users[id]?.shortName ?? t('newMessageDialog.formerMember')}</span>
                <button type="button" className="chip-x" aria-label={t('newMessageDialog.remove', { value: (users[id]?.name ?? t('newMessageDialog.personFallback')) })} onClick={() => toggle(id, false)}><Icon name="close" /></button>
              </li>
            ))}
          </ul>
        )}
        {/* Twist: the search field and the submit button share a row; the directory comes before recent messages */}
        <div className="newmsg-search">
          <input className="input" type="search" placeholder={t('newMessageDialog.searchByName')} aria-label={t('newMessageDialog.searchByName')} value={q} onChange={(e) => { setQ(e.target.value); setActive(0); moved.current = false; }} onKeyDown={onSearchKey} ref={searchRef} role="combobox" aria-expanded={rowCount > 0} aria-haspopup="listbox" aria-autocomplete="list" aria-controls="newmsg-lists" aria-activedescendant={rowCount ? 'newmsg-row-' + current : undefined} autoFocus />
          <button type="submit" className="btn btn-primary" disabled={!picked.length || busy || bot !== undefined}>{picked.length && existing !== null ? t('newMessageDialog.continue') : t('newMessageDialog.create')}</button>
        </div>
        <div className="newmsg-lists" id="newmsg-lists" role="listbox" aria-multiselectable="true" aria-label={t('newMessageDialog.searchByName')}>
          <section role="group" aria-labelledby="newmsg-dir">
            <h3 id="newmsg-dir" className="people-heading">{t('newMessageDialog.teamDirectory')}</h3>
            <ul className="people-pick" role="presentation">
              {directory.map((u, i) => (
                <li key={u.id} role="presentation">
                  <label role="option" aria-selected={picked.includes(u.id)} className={'newmsg-person' + (i === current ? ' is-active' : '')} id={'newmsg-row-' + i}>
                    <Avatar user={u} size="m" />
                    <span className="newmsg-text">
                      <span className="people-name">{u.name}{u.id === meId ? t('newMessageDialog.you') : ''}</span>
                      {u.profession && <span className="muted small">{u.profession}</span>}
                    </span>
                    <input type="checkbox" className="newmsg-check" tabIndex={-1} aria-hidden="true" checked={picked.includes(u.id)} onChange={(e) => toggle(u.id, e.target.checked)} />
                  </label>
                </li>
              ))}
              {!directory.length && <li role="presentation" className="muted">{t('newMessageDialog.nobodyMatches', { q })}</li>}
            </ul>
          </section>
          {recents.length > 0 && (
            <section role="group" aria-labelledby="newmsg-recent">
              <h3 id="newmsg-recent" className="people-heading">{t('newMessageDialog.recentMessages')}</h3>
              <ul className="people-pick" role="presentation">
                {recents.map((c, ri) => {
                  const names = c.userIds.filter((id) => id !== meId);
                  const first = users[names[0]];
                  const sub = !names.length ? '' : names.length === 1 ? users[names[0]]?.profession ?? '' : t('newMessageDialog.nameAndOthers', { name: users[names[0]]?.shortName ?? t('newMessageDialog.formerMember'), others: otherLabel(names.length - 1) });
                  return (
                    <li key={c.id} role="presentation">
                      <button type="button" role="option" aria-selected={false} tabIndex={-1} id={'newmsg-row-' + (directory.length + ri)} className={'people-recent newmsg-person' + (directory.length + ri === current ? ' is-active' : '')} onClick={() => {
                        onClose();
                        navigate('/w/' + ws + '/msg/' + c.id);
                      }}>
                        {isGroup(c, meId) ? <span className="group-badge" aria-hidden="true">{c.userIds.length}</span> : <Avatar user={first ?? users[meId!]} size="m" />}
                        <span className="newmsg-text">
                          <span className="people-name">{conversationTitle(c, users, meId)}</span>
                          {sub && <span className="muted small">{sub}</span>}
                        </span>
                        <span className="newmsg-continue">{t('newMessageDialog.continue')}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
        {onlyMe && <p className="dialog-note">{t('newMessageDialog.youReStartingA')}</p>}
        {bot !== undefined && <p className="field-error" role="alert">{t('newMessageDialog.botsLikeCanOnly', { name: users[bot]?.name })}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}
