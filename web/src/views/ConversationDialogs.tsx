import { useEffect, useState } from 'react';
import { useEmailInEnabled } from '../lib/emailIn.ts';
import { EmailInDialog, emailInText } from './EmailInDialog.tsx';
import { useNavigate } from 'react-router';
import type { Conversation, ConversationKind, Id, User } from '../api/types.ts';
import { copyConversationLink, LINK_TEXT } from '../lib/links.ts';
import { hotkeyCaps } from '../lib/hotkeys.ts';
import { toPlainText } from '../lib/mentions.ts';
import { sharedLabel } from '../lib/files.ts';
import { isConversationUnread } from '../lib/unread.ts';
import { addConversationUsers, archiveConversation, leaveConversation, muteConversation, removeConversationUser, renameConversation, setConversationRead } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { isMuted, muteDuration, type MuteDuration } from '../store/text.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { t } from '../i18n/index.ts';

type Names = Record<Id, Pick<User, 'name' | 'shortName'> | undefined>;

export function conversationTitle(c: { title?: string | null; userIds: Id[] }, users: Names, meId?: Id): string {
  if (c.title) return c.title;
  const others = c.userIds.filter((id) => id !== meId);
  if (!others.length) return (meId !== undefined ? users[meId]?.name : undefined) ?? t('conversationDialogs.me');
  if (others.length === 1) return users[others[0]]?.name ?? t('conversationDialogs.formerMember');
  const n = (id: Id) => users[id]?.shortName ?? t('conversationDialogs.formerMember');
  if (others.length === 2) return t('conversationDialogs.namesTwo', { a: n(others[0]), b: n(others[1]) });
  if (others.length === 3) return t('conversationDialogs.namesThree', { a: n(others[0]), b: n(others[1]), c: n(others[2]) });
  return t('conversationDialogs.namesMore', { a: n(others[0]), b: n(others[1]), c: n(others[2]), count: others.length - 3 });
}

// The server says what kind a conversation is. An older server leaves `kind` out, so this falls
// back to the same rule from the member count: 1 is a note to yourself, 2 is one-on-one, 3 or
// more is a group. A title does not change the kind.
export function conversationKind(c: { kind?: ConversationKind; userIds: Id[] }): ConversationKind {
  if (c.kind === 'direct' || c.kind === 'group' || c.kind === 'self') return c.kind;
  const n = new Set(c.userIds).size;
  return n <= 1 ? 'self' : n === 2 ? 'direct' : 'group';
}

// meId is kept in the signatures so callers don't change; the kind no longer depends on it.
export const isGroup = (c: { kind?: ConversationKind; userIds: Id[] }, _meId?: Id): boolean => conversationKind(c) === 'group';
export const isSelfConversation = (c: { kind?: ConversationKind; userIds: Id[] }, _meId?: Id): boolean => conversationKind(c) === 'self';

// A one-on-one chat whose other person has left the team. Someone who isn't loaded yet doesn't count as gone.
export function isWithFormerMember(c: Pick<Conversation, 'kind' | 'userIds'>, users: Record<Id, { removed?: boolean }>, meId?: Id): boolean {
  if (conversationKind(c) !== 'direct') return false;
  const other = c.userIds.find((u) => u !== meId);
  return other !== undefined && users[other]?.removed === true;
}

export function conversationSnippet(c: Pick<Conversation, 'snippet' | 'snippetCreator' | 'snippetAttachments' | 'userIds' | 'title' | 'kind'>, users: Names, meId?: Id): string {
  const text = toPlainText(c.snippet ?? '') || (c.snippetAttachments?.length ? sharedLabel(c.snippetAttachments) : '');
  if (!text) return t('conversationDialogs.sendAMessage');
  if (c.snippetCreator !== undefined && c.snippetCreator === meId) return t('conversationDialogs.snippetMine', { text });
  if (c.snippetCreator !== undefined && isGroup(c, meId)) return t('conversationDialogs.snippetBy', { name: users[c.snippetCreator]?.shortName ?? t('conversationDialogs.formerMember'), text });
  return text;
}

export function composerPlaceholder(c: Pick<Conversation, 'title' | 'userIds' | 'kind'>, users: Names, meId?: Id): string {
  if (isSelfConversation(c, meId)) return t('conversationDialogs.noteSomethingDown');
  if (isGroup(c, meId)) return t('conversationDialogs.groupMessage');
  return t('conversationDialogs.messageTo', { conversationTitle: conversationTitle(c, users, meId) });
}

export function otherLabel(count: number): string {
  return t('conversationDialogs.others', { count });
}

export const MUTE_CHOICES: { label: string; value: MuteDuration }[] = [
  { get label() { return t('conversationDialogs.for30Minutes'); }, value: '30min' },
  { get label() { return t('conversationDialogs.for1Hour'); }, value: { hours: 1 } },
  { get label() { return t('conversationDialogs.for3Hours'); }, value: { hours: 3 } },
  { get label() { return t('conversationDialogs.for8Hours'); }, value: { hours: 8 } },
  { get label() { return t('conversationDialogs.for24Hours'); }, value: { hours: 24 } },
  { get label() { return t('conversationDialogs.indefinitely'); }, value: 'indefinitely' },
];

export interface ConversationMenuActions {
  editTitle: () => void;
  mute: () => void;
  people: () => void;
  archived?: (archived: boolean) => void;
  // Given when the server has email-in turned on.
  emailIn?: () => void;
}

export function conversationMenuEntries(c: Conversation, meId: Id | undefined, variant: 'header' | 'row', a: ConversationMenuActions, nowSec = Math.floor(Date.now() / 1000)): MenuEntry[] {
  const unread = isConversationUnread(c);
  const muted = isMuted(c.mutedUntil, nowSec);
  const header = variant === 'header';
  const copy: MenuEntry = { label: LINK_TEXT.message, icon: 'link', onSelect: () => void copyConversationLink(c) };
  const read: MenuEntry = unread
    ? { label: header ? t('conversationDialogs.markAsRead') : t('conversationDialogs.markRead'), icon: 'markAllDone', shortcut: header ? hotkeyCaps('dmToggleRead') : undefined, onSelect: () => void setConversationRead(c.id, true) }
    : { label: t('conversationDialogs.markUnread'), icon: 'markUnread', shortcut: header ? hotkeyCaps('dmToggleRead') : undefined, onSelect: () => void setConversationRead(c.id, false) };
  const email: MenuEntry[] = a.emailIn ? [{ label: emailInText.menuMessage, icon: 'envelope', onSelect: a.emailIn }] : [];
  // A one-on-one that already has a title keeps Edit title, so it can still be changed or cleared.
  const title: MenuEntry[] = isGroup(c, meId) || c.title ? [{ label: t('conversationDialogs.editTitle'), icon: 'pencil', onSelect: a.editTitle }] : [];
  const mute: MenuEntry = muted ? { label: t('conversationDialogs.unmute'), icon: 'bell', onSelect: () => void muteConversation(c.id, null) } : { label: t('conversationDialogs.mute'), icon: 'mute', shortcut: header ? hotkeyCaps('dmToggleMute') : undefined, onSelect: a.mute };
  const people: MenuEntry = { label: t('conversationDialogs.addOrRemoveMembers'), icon: 'user', onSelect: a.people };
  const archive: MenuEntry = c.archived
    ? { label: header ? t('conversationDialogs.unarchiveMessage') : t('conversationDialogs.unarchive'), icon: 'archive', onSelect: () => void archiveConversation(c.id, false).then(() => a.archived?.(false)) }
    : { label: header ? t('conversationDialogs.archiveMessage') : t('conversationDialogs.archive'), icon: 'archive', onSelect: () => void archiveConversation(c.id, true).then(() => a.archived?.(true)) };
  // Twist's conversation header menu: who and what, then mute and read, then link, email and archive.
  if (header) return [...title, people, { separator: true }, mute, read, { separator: true }, copy, ...email, archive];
  return [copy, read, ...email, ...title, mute, people, { separator: true }, archive];
}

export function EditTitleDialog({ open, onClose, conv }: { open: boolean; onClose: () => void; conv: Conversation }) {
  const [value, setValue] = useState(conv.title ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setValue(conv.title ?? '');
  }, [open, conv.title]);
  return (
    <Dialog open={open} onClose={onClose} title={t('conversationDialogs.editMessageTitle')}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const ok = await renameConversation(conv.id, value);
        setBusy(false);
        if (ok) onClose();
      }}>
        <label className="field-label" htmlFor={'conv-title-' + conv.id}>{t('conversationDialogs.whatSThisGroup')}</label>
        <input id={'conv-title-' + conv.id} className="input" value={value} onChange={(e) => setValue(e.target.value)} placeholder={t('conversationDialogs.groupMessageTitle')} maxLength={200} autoFocus />
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('conversationDialogs.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || value.trim() === (conv.title ?? '')}>{t('conversationDialogs.save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function MuteDialog({ open, onClose, conv }: { open: boolean; onClose: () => void; conv: Conversation }) {
  const meId = useStore((s) => s.me?.id);
  const [choice, setChoice] = useState(0);
  useEffect(() => {
    if (open) setChoice(0);
  }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title={isGroup(conv, meId) ? t('conversationDialogs.muteGroupMessage') : t('conversationDialogs.muteMessage')}>
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        void muteConversation(conv.id, muteDuration(MUTE_CHOICES[choice].value));
        onClose();
      }}>
        <p className="dialog-sub">{t('conversationDialogs.turnOffNotificationsFor')}</p>
        <fieldset className="radio-list">
          <legend className="visually-hidden">{t('conversationDialogs.muteFor')}</legend>
          {MUTE_CHOICES.map((m, i) => (
            <label key={m.label} className="radio-row">
              <input type="radio" name={'mute-' + conv.id} checked={choice === i} onChange={() => setChoice(i)} />
              <span>{m.label}</span>
            </label>
          ))}
        </fieldset>
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('conversationDialogs.cancel')}</button>
          <button type="submit" className="btn btn-primary">{t('conversationDialogs.mute2')}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function ParticipantsDialog({ open, onClose, conv }: { open: boolean; onClose: () => void; conv: Conversation }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const navigate = useNavigate();
  const ws = useStore((s) => s.wsId);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Id[]>([]);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setQ('');
      setPicked([]);
    }
  }, [open]);
  const needle = q.trim().toLowerCase();
  const match = (u: User) => !needle || u.name.toLowerCase().includes(needle);
  const members = conv.userIds.map((id) => users[id]).filter((u) => !!u).filter(match);
  const addable = Object.values(users)
    .filter((u) => !conv.userIds.includes(u.id) && !u.removed && !u.bot && match(u))
    .sort((a, b) => a.name.localeCompare(b.name));
  const group = isGroup(conv, meId);
  return (
    <Dialog open={open} onClose={onClose} title={t('conversationDialogs.addPeople')} className="dialog-people">
      <div className="stack">
        <input className="input" type="search" placeholder={t('conversationDialogs.searchByName')} aria-label={t('conversationDialogs.searchByName')} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <h3 className="people-heading">{t('conversationDialogs.peopleInThisGroup')}</h3>
        <ul className="people-pick">
          {members.map((u) => (
            <li key={u.id} className="people-row">
              <Avatar user={u} size="s" />
              <span className="people-name">{u.name}</span>
              {u.profession && <span className="muted small">{u.profession}</span>}
              {group && (u.id === meId ? (
                <button type="button" className="btn btn-s" onClick={() => setLeaving(true)}>{t('conversationDialogs.leave')}</button>
              ) : (
                <button type="button" className="btn btn-s" onClick={() => void removeConversationUser(conv.id, u.id)}>{t('conversationDialogs.remove')}</button>
              ))}
            </li>
          ))}
          {!members.length && <li className="muted">{t('conversationDialogs.nobodyMatches', { q })}</li>}
        </ul>
        {addable.length > 0 && (
          <>
            <h3 className="people-heading">{t('conversationDialogs.teamDirectory')}</h3>
            <ul className="people-pick">
              {addable.map((u) => (
                <li key={u.id}>
                  <label>
                    <input type="checkbox" checked={picked.includes(u.id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, u.id] : p.filter((x) => x !== u.id)))} />
                    <Avatar user={u} size="s" /> <span>{u.name}</span> {u.profession && <span className="muted small">{u.profession}</span>}
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('conversationDialogs.close')}</button>
          <button type="button" className="btn btn-primary" disabled={!picked.length || busy} onClick={async () => {
            setBusy(true);
            const ok = await addConversationUsers(conv.id, picked);
            setBusy(false);
            if (ok) setPicked([]);
          }}>{t('conversationDialogs.add')}{picked.length ? ' ' + picked.length : ''}</button>
        </div>
      </div>
      <ConfirmDialog open={leaving} onClose={() => setLeaving(false)} title={t('conversationDialogs.leaveGroupMessage')} description={t('conversationDialogs.areYouSureYou')} confirmLabel={t('conversationDialogs.leave')} destructive onConfirm={async () => {
        if (await leaveConversation(conv.id)) {
          onClose();
          navigate('/w/' + ws + '/msg');
        }
      }} />
    </Dialog>
  );
}

export function ConversationMenu({ conv, variant, className }: { conv: Conversation; variant: 'header' | 'row'; className?: string }) {
  const meId = useStore((s) => s.me?.id);
  const ws = useStore((s) => s.wsId);
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<null | 'title' | 'mute' | 'people' | 'email'>(null);
  const emailIn = useEmailInEnabled();
  const entries = conversationMenuEntries(conv, meId, variant, {
    editTitle: () => setDialog('title'),
    mute: () => setDialog('mute'),
    people: () => setDialog('people'),
    emailIn: emailIn && !conv.archived ? () => setDialog('email') : undefined,
    archived: (archived) => {
      if (variant === 'header' && archived) navigate('/w/' + ws + '/msg');
    },
  });
  return (
    <span className={className}>
      <Menu label={t('conversationDialogs.messageOptions')} items={entries} />
      <EditTitleDialog open={dialog === 'title'} onClose={() => setDialog(null)} conv={conv} />
      {dialog === 'email' ? <EmailInDialog open onClose={() => setDialog(null)} kind="conversation" id={conv.id} group={isGroup(conv, meId)} /> : null}
      <MuteDialog open={dialog === 'mute'} onClose={() => setDialog(null)} conv={conv} />
      <ParticipantsDialog open={dialog === 'people'} onClose={() => setDialog(null)} conv={conv} />
    </span>
  );
}
