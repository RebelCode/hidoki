import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useEmailInEnabled } from '../lib/emailIn.ts';
import { LazyMarkdown } from './lazyDialogs.ts';
import { EmailInDialog, emailInText } from './EmailInDialog.tsx';
import { Link, useLocation, useNavigate } from 'react-router';
import { api } from '../api/client.ts';
import type { Agent, Channel, ChannelNotify, ChannelSymbol, Id, WorkspaceUser } from '../api/types.ts';
import { BRAND } from '../brand.ts';
import { copyChannelLink } from '../lib/links.ts';
import { archiveChannel, channelAction, createChannel, deleteChannel, errorMessage, setChannelAutoRead, setChannelMembers, setChannelNotify, updateChannel } from '../store/actions.ts';
import { setState, useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { ChannelIcon, channelColor, Icon } from '../ui/Icon.tsx';
import { ActionSheet } from '../ui/ActionSheet.tsx';
import { EmojiPicker } from '../ui/EmojiPicker.tsx';
import { Popover } from '../ui/Popover.tsx';
import { CHANNEL_ICONS, ICON_LABEL, symbolEmoji, symbolIcon, symbolText, type ChannelIconName } from '../lib/channelSymbols.ts';
import { Menu, type MenuEntry } from '../ui/Menu.tsx';
import { archivedText, channelText, createText, fill, menuText, settingsText } from './channelText.ts';
import { ownerCantSee, ownerReachWarning } from './admin/agents.ts';
import { t } from '../i18n/index.ts';
import { useOnline } from '../lib/online.ts';
import { LOGO_ACCEPT, LOGO_MAX, LOGO_TYPES } from '../lib/logos.ts';
import { noConnection } from '../lib/offlineText.ts';
import { RecurringThreadsDialog } from './RecurringThreadsDialog.tsx';
import { TemplatesDialog } from './TemplatesDialog.tsx';

const COLORS = Array.from({ length: 12 }, (_, i) => i);

export const sameSymbol = (a: ChannelSymbol | null, b: ChannelSymbol | null) => JSON.stringify(a) === JSON.stringify(b);

export function useChannelPower(channel: Channel | undefined) {
  const me = useStore((s) => s.me);
  const role = useStore((s) => (s.me ? s.users[s.me.id]?.role : undefined));
  const admin = role === 'ADMIN';
  const manager = !!channel && !!me && (admin || channel.creator === me.id);
  return { admin, manager, member: !!channel?.isMember, canEdit: manager || !!channel?.isMember };
}

function usePeople(exclude: Id[] = []) {
  const users = useStore((s) => s.users);
  return useMemo(() => Object.values(users).filter((u) => !u.removed && !u.pending && !u.bot && !exclude.includes(u.id)).sort((a, b) => a.name.localeCompare(b.name)), [users, exclude]);
}

export function PeoplePicker({ selected, onChange, placeholder, exclude, groups, selectedGroups, onGroups, label }: {
  selected: Id[];
  onChange: (ids: Id[]) => void;
  placeholder: string;
  exclude?: Id[];
  groups?: boolean;
  selectedGroups?: Id[];
  onGroups?: (ids: Id[]) => void;
  label: string;
}) {
  const people = usePeople(exclude);
  const allGroups = useStore((s) => s.groups);
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown = people.filter((u) => !needle || u.name.toLowerCase().includes(needle));
  const shownGroups = groups ? allGroups.filter((g) => !needle || g.name.toLowerCase().includes(needle)) : [];
  const toggle = (id: Id) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const toggleGroup = (id: Id) => onGroups?.((selectedGroups ?? []).includes(id) ? (selectedGroups ?? []).filter((x) => x !== id) : [...(selectedGroups ?? []), id]);
  return (
    <div className="stack cd-picker">
      <input className="input" type="search" placeholder={placeholder} aria-label={label} value={q} onChange={(e) => setQ(e.target.value)} />
      <ul className="people-pick cd-people">
        {shownGroups.map((g) => (
          <li key={'g' + g.id}>
            <label>
              <input type="checkbox" checked={(selectedGroups ?? []).includes(g.id)} onChange={() => toggleGroup(g.id)} />
              <span className="group-badge group-badge-s" aria-hidden="true"><Icon name="users" /></span>
              <span>{g.name}</span> <span className="muted small">{g.userIds.length}</span>
            </label>
          </li>
        ))}
        {shown.map((u) => (
          <li key={u.id}>
            <label>
              <input type="checkbox" checked={selected.includes(u.id)} onChange={() => toggle(u.id)} />
              <Avatar user={u} size="s" /> <span className="cd-person"><span>{u.name}</span> {u.profession && <span className="muted small">{u.profession}</span>}</span>
            </label>
          </li>
        ))}
        {!shown.length && !shownGroups.length && <li className="muted">{t('channelDialogs.nobodyMatches', { q })}</li>}
      </ul>
    </div>
  );
}

const GRID_COLUMNS = 6;
type Cell = ChannelIconName | null;
const CELLS: Cell[] = [null, ...CHANNEL_ICONS];

// The "Channel icon" grid: "#" (no icon) then the allowlist, six to a row. Arrow keys move,
// Enter or Space picks, and picking leaves the popover open so colour can change too.
export function SymbolGrid({ symbol, color, onSymbol }: { symbol: ChannelSymbol | null; color: number; onSymbol: (s: ChannelSymbol | null) => void }) {
  const current: Cell = symbolIcon(symbol);
  const selected = symbolEmoji(symbol) ? -1 : CELLS.indexOf(current);
  const [focus, setFocus] = useState(Math.max(0, selected));
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (to: number) => {
    const i = Math.max(0, Math.min(CELLS.length - 1, to));
    setFocus(i);
    refs.current[i]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: GRID_COLUMNS, ArrowUp: -GRID_COLUMNS } as Record<string, number>;
    if (e.key in step) move(focus + step[e.key]!);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(CELLS.length - 1);
    else return;
    e.preventDefault();
  };
  const tint = channelColor({ id: color, color });
  return (
    <div className="cd-icon-grid" role="radiogroup" aria-label={symbolText.title} onKeyDown={onKeyDown}>
      {CELLS.map((cell, i) => (
        <button
          key={cell ?? '#'}
          ref={(el) => { refs.current[i] = el; }}
          type="button"
          role="radio"
          aria-checked={i === selected}
          aria-label={cell ? ICON_LABEL[cell] : symbolText.noIcon}
          title={cell ? ICON_LABEL[cell] : symbolText.noIcon}
          tabIndex={i === focus ? 0 : -1}
          className={'cd-icon-cell' + (i === selected ? ' is-on' : '')}
          style={{ color: tint }}
          onFocus={() => setFocus(i)}
          onClick={() => onSymbol(cell ? { kind: 'icon', name: cell } : null)}
        >
          <Icon name={cell ?? 'hash'} />
        </button>
      ))}
    </div>
  );
}

type SymbolTab = 'icons' | 'emoji' | 'logo';

export function SymbolPicker({ color, onColor, symbol, onSymbol, logoChannel }: {
  color: number; onColor: (c: number) => void; symbol: ChannelSymbol | null; onSymbol: (s: ChannelSymbol | null) => void;
  // Set for admins in Channel settings: the channel whose logo the "Upload logo" tab changes.
  logoChannel?: Channel;
}) {
  const [tab, setTab] = useState<SymbolTab>(logoChannel?.logoUrl ? 'logo' : symbolEmoji(symbol) ? 'emoji' : 'icons');
  const tabs: [SymbolTab, string][] = [['icons', symbolText.icons], ['emoji', symbolText.emoji], ...(logoChannel ? [['logo', symbolText.uploadLogo] as [SymbolTab, string]] : [])];
  return (
    <div className="stack cd-symbol">
      <h3 className="cd-sub">{symbolText.title}</h3>
      <div className="tabs cd-tabs cd-symbol-tabs" role="tablist" aria-label={symbolText.title}>
        {tabs.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={'tab' + (tab === key ? ' is-active' : '')} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      <div role="tabpanel" aria-label={tabs.find(([key]) => key === tab)?.[1]}>
        {tab === 'logo' && logoChannel
          ? <LogoTab channel={logoChannel} symbol={symbol} color={color} />
          : tab === 'icons'
            ? <SymbolGrid symbol={symbol} color={color} onSymbol={onSymbol} />
            : <EmojiPicker onPick={(emoji) => onSymbol({ kind: 'emoji', emoji })} />}
      </div>
      <h3 className="cd-sub">{symbolText.colour}</h3>
      <div className="cd-swatches" role="radiogroup" aria-label={t('channelDialogs.iconColour')}>
        {COLORS.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={t('channelDialogs.colour', { value: (c + 1) })} className={'cd-swatch' + (color === c ? ' is-on' : '')} style={{ background: channelColor({ id: c, color: c }) }} onClick={() => onColor(c)} />
        ))}
      </div>
    </div>
  );
}

// Checked in the browser before uploading; the server checks the same.
export function logoProblem(file: Pick<File, 'type' | 'size'>): string | null {
  if (!LOGO_TYPES.test(file.type)) return symbolText.logoWrongType;
  if (file.size > LOGO_MAX) return symbolText.logoTooBig;
  return null;
}

// The "Upload logo" tab, admins only. Unlike name and colour, the logo saves straight away, as the
// workspace logo does.
function LogoTab({ channel, symbol, color }: { channel: Channel; symbol: ChannelSymbol | null; color: number }) {
  const live = useStore((s) => s.channels[channel.id]) ?? channel;
  const online = useOnline();
  const [busy, setBusy] = useState<null | 'upload' | 'remove'>(null);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const refocus = useRef(false);
  // Focus goes back to the file button once it is enabled again after an upload or removal.
  useEffect(() => {
    if (busy === null && refocus.current) {
      refocus.current = false;
      input.current?.focus();
    }
  }, [busy]);
  const apply = async (logoFileId: string | null) => {
    const saved = await api.updateChannel(channel.id, { logoFileId });
    setState((s) => {
      const ch = s.channels[channel.id];
      return ch ? { ...s, channels: { ...s.channels, [channel.id]: { ...ch, ...saved } } } : s;
    });
  };
  const run = async (kind: 'upload' | 'remove', work: () => Promise<void>) => {
    setBusy(kind);
    setError('');
    try {
      await work();
    } catch {
      setError(symbolText.logoFailed);
    } finally {
      refocus.current = true;
      setBusy(null);
    }
  };
  const onFile = (file: File | undefined) => {
    if (!file) return;
    const problem = logoProblem(file);
    if (problem) return setError(problem);
    void run('upload', async () => {
      const uploaded = await api.upload(channel.workspaceId, file);
      if (!uploaded.fileId) throw new Error(symbolText.logoFailed);
      await apply(uploaded.fileId);
    });
  };
  const disabled = busy !== null || !online;
  const offline = online ? undefined : noConnection();
  return (
    <div className="cd-logo avatar-edit">
      <span className="cd-logo-tile"><ChannelIcon channel={{ ...live, color, symbol }} /></span>
      <div className="stack-s">
        <label className="btn file-btn" aria-disabled={disabled} title={offline}>
          <input ref={input} type="file" accept={LOGO_ACCEPT} disabled={disabled}
            onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ''; }} />
          {busy === 'upload' ? symbolText.uploading : live.logoUrl ? symbolText.replaceLogo : symbolText.uploadLogo}
        </label>
        {live.logoUrl && (
          <button type="button" className="btn btn-ghost" disabled={disabled} title={offline} onClick={() => void run('remove', () => apply(null))}>
            {busy === 'remove' ? symbolText.removing : symbolText.removeLogo}
          </button>
        )}
        <span className="field-hint">{symbolText.logoHint}</span>
        {error && <span className="field-error" role="alert">{error}</span>}
      </div>
    </div>
  );
}

function IconAndName({ color, onColor, symbol, onSymbol, isPublic, name, onName, id, logoChannel }: {
  color: number; onColor: (c: number) => void;
  symbol: ChannelSymbol | null; onSymbol: (s: ChannelSymbol | null) => void;
  isPublic: boolean; name: string; onName: (v: string) => void; id: string;
  logoChannel?: Channel;
}) {
  const [open, setOpen] = useState(false);
  const logoUrl = useStore((s) => (logoChannel ? s.channels[logoChannel.id]?.logoUrl : undefined)) ?? logoChannel?.logoUrl;
  const close = useCallback(() => setOpen(false), []);
  return (
    <div className="stack">
      <label className="field-label" htmlFor={id}>{createText.channelNameLabel}</label>
      <div className="row cd-name">
        <span className="anchor cd-icon-anchor">
          <button type="button" data-popover-trigger className="cd-icon-btn" aria-haspopup="dialog" aria-expanded={open} aria-label={symbolText.trigger(symbol)} title={symbolText.title} onClick={() => setOpen((o) => !o)}>
            <ChannelIcon channel={{ id: color, color, public: isPublic, symbol, logoUrl }} />
          </button>
          <Popover open={open} onClose={close} className="cd-symbol-popover" label={symbolText.title} floating>
            <SymbolPicker color={color} onColor={onColor} symbol={symbol} onSymbol={onSymbol} logoChannel={logoChannel} />
          </Popover>
        </span>
        <input id={id} className="input grow" value={name} onChange={(e) => onName(e.target.value)} maxLength={80} placeholder={createText.channelNamePlaceholder} autoFocus required />
      </div>
    </div>
  );
}

// Twist picks privacy from a select: "# Public – Anyone on your team can join".
function Privacy({ isPublic, onChange }: { isPublic: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="field">
      <span className="field-label">{createText.privacySettingsLabel}</span>
      <span className="cd-select">
        <Icon name={isPublic ? 'hash' : 'lock'} />
        <select className="input" value={isPublic ? 'public' : 'private'} onChange={(e) => onChange(e.target.value === 'public')}>
          <option value="public">{t('channelDialogs.public')} – {createText.publicPrivacyExplanation}</option>
          <option value="private">{t('channelDialogs.private')} – {createText.privatePrivacyExplanationShort}</option>
        </select>
        <svg className="icon cd-select-arrows" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 9.5l4-4 4 4M8 14.5l4 4 4-4" /></svg>
      </span>
    </label>
  );
}

// Admins only: an alerts channel keeps automated posts out of everyone's Inbox.
function AlertsToggle({ id, on, onChange }: { id: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="field cd-alerts">
      <label className="check"><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} aria-describedby={id + '-hint'} /> {createText.alertsChannel}</label>
      <p id={id + '-hint'} className="field-hint">{createText.alertsChannelHint}</p>
    </div>
  );
}

function Defaults({ everyone, onEveryone, users, onUsers, groups, onGroups }: { everyone: boolean; onEveryone: (v: boolean) => void; users: Id[]; onUsers: (v: Id[]) => void; groups: Id[]; onGroups: (v: Id[]) => void }) {
  return (
    <div className="stack">
      <h3 className="cd-sub">{createText.notifyDefaultHeader}</h3>
      <p className="muted small cd-explain">{createText.notifyDefaultExplainer}</p>
      <label className="cd-radio"><input type="radio" name="defaults" checked={!everyone} onChange={() => onEveryone(false)} /><span>{createText.notifyDefaultEveryoneInChannelLabel}</span></label>
      <label className="cd-radio"><input type="radio" name="defaults" checked={everyone} onChange={() => onEveryone(true)} /><span>{createText.notifyDefaultDefaultRecipientsLabel}</span></label>
      {everyone && <PeoplePicker label={t('channelDialogs.defaultParticipants')} placeholder={createText.addMembersPlaceholder} selected={users} onChange={onUsers} groups selectedGroups={groups} onGroups={onGroups} />}
    </div>
  );
}

function InviteHint({ ws, onClose }: { ws: Id; onClose: () => void }) {
  const [before, rest] = createText.inviteToTeam.split('<0>');
  const [label, after] = rest.split('</0>');
  return (
    <p className="muted small">
      {before}
      <Link to={'/w/' + ws + '/settings/members'} onClick={onClose}>{label}</Link>
      {after}
    </p>
  );
}

export function CreateChannelDialog({ open, onClose, ws, initialName = '' }: { open: boolean; onClose: () => void; ws: Id; initialName?: string }) {
  const navigate = useNavigate();
  const [step, setStep] = useState<'details' | 'members' | 'defaults'>('details');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isPublic, setPublic] = useState(true);
  const [alerts, setAlerts] = useState(false);
  const isAdmin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const [color, setColor] = useState(() => Math.floor(Math.random() * 12));
  const [symbol, setSymbol] = useState<ChannelSymbol | null>(null);
  const [members, setMembers] = useState<Id[]>([]);
  const [custom, setCustom] = useState(false);
  const [defUsers, setDefUsers] = useState<Id[]>([]);
  const [defGroups, setDefGroups] = useState<Id[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const meId = useStore((s) => s.me?.id);
  useEffect(() => {
    if (!open) return;
    setStep('details'); setName(initialName); setDescription(''); setPublic(true); setAlerts(false); setMembers([]); setCustom(false); setDefUsers([]); setDefGroups([]); setError(''); setColor(Math.floor(Math.random() * 12)); setSymbol(null);
  }, [open, initialName]);
  const next = () => setStep(step === 'details' ? (isPublic ? 'defaults' : 'members') : 'defaults');
  const back = () => setStep(step === 'defaults' ? (isPublic ? 'details' : 'members') : 'details');
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const ch = await createChannel({
        name: name.trim(), description: description.trim(), public: isPublic, color, ...(symbol ? { symbol } : {}),
        userIds: isPublic ? [] : members, useDefaultRecipients: custom, defaultRecipients: custom ? defUsers : [], defaultGroups: custom ? defGroups : [],
        generalThread: true,
        ...(isAdmin && alerts ? { alerts: true } : {}),
      });
      onClose();
      navigate('/w/' + ws + '/ch/' + ch.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const title = step === 'details' ? createText.createHeader : step === 'members' ? createText.addMembersHeader : createText.notifyDefaultHeader;
  return (
    <Dialog open={open} onClose={onClose} title={title} className="dialog-channel dialog-create">
      <form className="stack cd-form" onSubmit={(e) => { e.preventDefault(); if (step === 'defaults') void submit(); else next(); }}>
        {step === 'details' && (
          <>
            <IconAndName id="cd-new-name" color={color} onColor={setColor} symbol={symbol} onSymbol={setSymbol} isPublic={isPublic} name={name} onName={setName} />
            <label className="field"><span className="field-label">{createText.descriptionLabel}</span><textarea className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} placeholder={createText.descriptionPlaceholder} /></label>
            <Privacy isPublic={isPublic} onChange={setPublic} />
            {isAdmin && <AlertsToggle id="cd-new-alerts" on={alerts} onChange={setAlerts} />}
          </>
        )}
        {step === 'members' && (
          <>
            <p className="muted small cd-explain">{createText.privatePrivacyExplanation}</p>
            <PeoplePicker label={createText.addMembersLabel} placeholder={createText.addMembersPlaceholder} selected={members} onChange={setMembers} exclude={meId ? [meId] : []} />
            <InviteHint ws={ws} onClose={onClose} />
          </>
        )}
        {step === 'defaults' && <Defaults everyone={custom} onEveryone={setCustom} users={defUsers} onUsers={setDefUsers} groups={defGroups} onGroups={setDefGroups} />}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end cd-actions">
          <span className="cd-steps" aria-hidden="true">
            {(isPublic ? ['details', 'defaults'] : ['details', 'members', 'defaults']).map((s) => <span key={s} className={s === step ? 'is-on' : undefined} />)}
          </span>
          {step !== 'details' ? <button type="button" className="btn" onClick={back}>{createText.backAction}</button> : <button type="button" className="btn" onClick={onClose}>{createText.cancelAction}</button>}
          {step === 'defaults' ? (
            <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>{createText.createAction}</button>
          ) : (
            <button type="submit" className="btn btn-primary" disabled={!name.trim()}>{createText.nextAction}</button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

function MembersTab({ channel }: { channel: Channel }) {
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const { manager } = useChannelPower(channel);
  const ids = channel.memberIds ?? [];
  const [removing, setRemoving] = useState<WorkspaceUser | null>(null);
  const [adding, setAdding] = useState<Id[]>([]);
  const members = ids.map((id) => users[id]).filter((u): u is WorkspaceUser => !!u).sort((a, b) => a.name.localeCompare(b.name));
  const canEdit = manager || channel.public;
  const add = async () => {
    if (await setChannelMembers(channel.id, [...ids, ...adding])) setAdding([]);
  };
  // An agent's keys reach only what its owner can see, so say so when its owner isn't in here.
  const addingAgents = adding.some((id) => users[id]?.kind === 'agent');
  const [agents, setAgents] = useState<Agent[] | null>(null);
  useEffect(() => {
    if (addingAgents && !agents) api.agents(channel.workspaceId).then(setAgents, () => setAgents([]));
  }, [addingAgents, agents, channel.workspaceId]);
  const reachWarnings = (agents ?? []).filter((a) => adding.includes(a.id) && a.ownerId != null).flatMap((a) => {
    const owner = users[a.ownerId!];
    const after = { public: channel.public, memberIds: channel.memberIds && [...channel.memberIds, ...adding] };
    if (!owner || !ownerCantSee(after, owner)) return [];
    const text = ownerReachWarning(owner.id === me?.id ? null : owner.name, [channel.name]);
    return text ? [a.name + ': ' + text] : [];
  });
  return (
    <div className="stack">
      {canEdit && (
        <>
          <h3 className="cd-sub">{createText.addMembersLabel}</h3>
          <PeoplePicker label={createText.addMembersLabel} placeholder={settingsText.addMembersPlaceholder} selected={adding} onChange={setAdding} exclude={ids} />
          {reachWarnings.map((w) => <p key={w} className="field-hint" role="status">{w}</p>)}
          {adding.length > 0 && <div className="row-end"><button type="button" className="btn btn-primary" onClick={() => void add()}>{t('channelDialogs.addPeople', { count: adding.length })}</button></div>}
        </>
      )}
      <h3 className="cd-sub">{t('members.count', { count: members.length })}</h3>
      <ul className="rows cd-members">
        {members.map((u) => (
          <li key={u.id} className="item-row">
            <Avatar user={u} size="s" />
            <div className="item-main"><span className="item-title">{u.name}</span>{u.profession && <span className="muted small">{u.profession}</span>}</div>
            {(manager || u.id === me?.id) && <button type="button" className="btn btn-s" onClick={() => setRemoving(u)}>{u.id === me?.id ? settingsText.leaveTrigger : settingsText.removeTrigger}</button>}
          </li>
        ))}
      </ul>
      <Dialog open={!!removing} onClose={() => setRemoving(null)} title={removing?.id === me?.id ? settingsText.leaveConfirmationTitle : settingsText.removeConfirmationTitle} className="dialog-confirm">
        <p className="confirm-text">{removing?.id === me?.id ? fill(settingsText.leaveConfirmationDescription, { channel_name: channel.name }) : fill(settingsText.removeConfirmationDescription, { user_name: removing?.name ?? '', channel_name: channel.name })}</p>
        <div className="confirm-actions">
          <button type="button" className="btn" onClick={() => setRemoving(null)}>{createText.cancelAction}</button>
          <button type="button" className="btn btn-primary btn-danger" autoFocus onClick={() => {
            const u = removing;
            setRemoving(null);
            if (!u) return;
            if (u.id === me?.id) void channelAction(channel.id, 'leave');
            else void setChannelMembers(channel.id, ids.filter((x) => x !== u.id));
          }}>{removing?.id === me?.id ? settingsText.leaveConfirmationAction : settingsText.removeConfirmationAction}</button>
        </div>
      </Dialog>
    </div>
  );
}

export function EditChannelDialog({ channel, open, onClose, tab: initialTab = 'edit' }: { channel: Channel; open: boolean; onClose: () => void; tab?: 'edit' | 'members' }) {
  const { admin, manager } = useChannelPower(channel);
  const [tab, setTab] = useState(initialTab);
  const [alerts, setAlerts] = useState(!!channel.alerts);
  const [name, setName] = useState(channel.name);
  const [description, setDescription] = useState(channel.description ?? '');
  const [isPublic, setPublic] = useState(channel.public);
  const [color, setColor] = useState(channel.color ?? channel.id % 12);
  const [symbol, setSymbol] = useState<ChannelSymbol | null>(channel.symbol ?? null);
  const [custom, setCustom] = useState(!!channel.useDefaultRecipients);
  const [defUsers, setDefUsers] = useState<Id[]>(channel.defaultRecipients ?? []);
  const [defGroups, setDefGroups] = useState<Id[]>(channel.defaultGroups ?? []);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setTab(initialTab); setName(channel.name); setDescription(channel.description ?? ''); setPublic(channel.public); setColor(channel.color ?? channel.id % 12); setSymbol(channel.symbol ?? null); setAlerts(!!channel.alerts);
    setCustom(!!channel.useDefaultRecipients); setDefUsers(channel.defaultRecipients ?? []); setDefGroups(channel.defaultGroups ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTab, channel.id]);
  const save = async () => {
    setBusy(true);
    const ok = await updateChannel(channel.id, {
      name: name.trim(), description: description.trim(), color,
      ...(sameSymbol(symbol, channel.symbol ?? null) ? {} : { symbol }),
      ...(manager && isPublic !== channel.public ? { public: isPublic } : {}),
      ...(admin && alerts !== !!channel.alerts ? { alerts } : {}),
      useDefaultRecipients: custom, defaultRecipients: custom ? defUsers : [], defaultGroups: custom ? defGroups : [],
    });
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog open={open} onClose={onClose} title={settingsText.channelSettingsHeader} className="dialog-channel">
      <div className="tabs cd-tabs" role="tablist" aria-label={settingsText.channelSettingsHeader}>
        <button type="button" role="tab" aria-selected={tab === 'edit'} className={'tab' + (tab === 'edit' ? ' is-active' : '')} onClick={() => setTab('edit')}>{settingsText.editChannelAction}</button>
        <button type="button" role="tab" aria-selected={tab === 'members'} className={'tab' + (tab === 'members' ? ' is-active' : '')} onClick={() => setTab('members')}>{settingsText.manageMembersTab}</button>
      </div>
      {tab === 'edit' ? (
        <form className="stack cd-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <IconAndName id="cd-edit-name" color={color} onColor={setColor} symbol={symbol} onSymbol={setSymbol} isPublic={isPublic} name={name} onName={setName} logoChannel={admin ? channel : undefined} />
          <label className="field"><span className="field-label">{createText.descriptionLabel}</span><textarea className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} placeholder={createText.descriptionPlaceholder} /></label>
          {manager && <Privacy isPublic={isPublic} onChange={setPublic} />}
          {admin && <AlertsToggle id="cd-edit-alerts" on={alerts} onChange={setAlerts} />}
          <Defaults everyone={custom} onEveryone={setCustom} users={defUsers} onUsers={setDefUsers} groups={defGroups} onGroups={setDefGroups} />
          <div className="row-end">
            <button type="button" className="btn btn-ghost" onClick={onClose}>{createText.cancelAction}</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>{settingsText.editChannelSaveAction}</button>
          </div>
        </form>
      ) : (
        <div className="cd-form"><MembersTab channel={channel} /></div>
      )}
    </Dialog>
  );
}

function ConfirmBox({ open, onClose, title, description, action, destructive, onConfirm, closeOnly }: { open: boolean; onClose: () => void; title: string; description: string; action?: string; destructive?: boolean; onConfirm?: () => void; closeOnly?: boolean }) {
  return (
    <Dialog open={open} onClose={onClose} title={title} className="dialog-confirm">
      <p className="confirm-text">{description}</p>
      <div className="confirm-actions">
        <button type="button" className="btn" onClick={onClose}>{closeOnly ? channelText.actionClose : createText.cancelAction}</button>
        {!closeOnly && <button type="button" className={'btn btn-primary' + (destructive ? ' btn-danger' : '')} autoFocus onClick={() => { onClose(); onConfirm?.(); }}>{action}</button>}
      </div>
    </Dialog>
  );
}

export function DeleteChannelDialog({ channel, open, onClose }: { channel: Channel; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setSure(false); }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title={channelText.deleteChannelTitle} className="dialog-confirm">
      <p className="confirm-text">{fill(channelText.deleteChannelDescription, { channel_name: channel.name, brand: BRAND.name })}</p>
      <label className="check cd-sure"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> {channelText.deleteChannelCheckbox}</label>
      <div className="confirm-actions">
        <button type="button" className="btn" onClick={onClose}>{channelText.actionClose}</button>
        <button type="button" className="btn btn-primary btn-danger" disabled={!sure || busy} onClick={async () => {
          setBusy(true);
          const ok = await deleteChannel(channel.id);
          setBusy(false);
          if (ok) {
            onClose();
            if (location.pathname.includes('/ch/' + channel.id)) navigate('/w/' + channel.workspaceId + '/inbox');
          }
        }}>{channelText.deleteChannelAction}</button>
      </div>
    </Dialog>
  );
}

type Which = 'edit' | 'members' | 'archive' | 'unarchive' | 'delete' | 'leave' | 'email' | 'recurring' | 'templates' | null;

const CLOSED_CHANGED = 'hidoki-closed-changed';

// Whether a channel lists its closed threads; the channel page and every channel menu share it.
export function useShowClosed(channelId: Id): [boolean, (show: boolean) => void] {
  const key = 'hidoki-closed:' + channelId;
  const show = useSyncExternalStore(
    (fn) => {
      window.addEventListener(CLOSED_CHANGED, fn);
      window.addEventListener('storage', fn);
      return () => {
        window.removeEventListener(CLOSED_CHANGED, fn);
        window.removeEventListener('storage', fn);
      };
    },
    () => localStorage.getItem(key) === '1',
  );
  const set = (on: boolean) => {
    if (on) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
    window.dispatchEvent(new Event(CLOSED_CHANGED));
  };
  return [show, set];
}

// guest: a guest member doesn't get Recurring threads or Manage templates, which they can't set up or see.
type ChannelMenuFlags = { admin: boolean; manager: boolean; member: boolean; canEdit: boolean; emailIn: boolean; showClosed: boolean; guest?: boolean };
type ChannelMenuOps = { open: (which: Exclude<Which, null>) => void; integrations: () => void; copyLink: () => void; favorite: () => void; autoRead: () => void; notify: (level: ChannelNotify) => void; toggleClosed: () => void };

const NOTIFY_LEVELS: ChannelNotify[] = ['all', 'mentions', 'none'];
const notifyLabel = (level: ChannelNotify) => (level === 'all' ? menuText.notifyAll : level === 'mentions' ? menuText.notifyMentions : menuText.notifyNone);

export function channelMenuEntries(channel: Channel, f: ChannelMenuFlags, ops: ChannelMenuOps): MenuEntry[] {
  const { admin, manager, member, canEdit, emailIn, showClosed } = f;
  return [
    ...(canEdit ? [{ label: menuText.editChannel, icon: 'pencil', onSelect: () => ops.open('edit') } as const] : []),
    ...(canEdit ? [{ label: menuText.addMembers, icon: 'addMember', onSelect: () => ops.open('members') } as const] : []),
    { separator: true },
    { label: menuText.copyLinkToChannel, icon: 'link', onSelect: ops.copyLink },
    ...(member ? [{ label: channel.favorited ? menuText.removeFromFavorites : menuText.addToFavorites, icon: 'star', onSelect: ops.favorite } as const] : []),
    ...(member ? [{ label: menuText.autoMarkReadDaily, icon: 'markAllRead', checked: !!channel.autoReadDaily, onSelect: ops.autoRead } as const] : []),
    ...(member && !f.guest ? [{ label: menuText.recurringThreads, icon: 'clock', onSelect: () => ops.open('recurring') } as const] : []),
    ...(member && !f.guest ? [{ label: menuText.manageTemplates, icon: 'file', onSelect: () => ops.open('templates') } as const] : []),
    // Members of an alerts channel pick which of its posts notify them; no choice saved means mentions.
    ...(member && channel.alerts ? [{
      label: menuText.notifications, icon: 'bell', onSelect: () => {},
      submenu: NOTIFY_LEVELS.map((level) => ({ label: notifyLabel(level), radio: true, checked: (channel.notify ?? 'mentions') === level, onSelect: () => ops.notify(level) })),
    } as const] : []),
    ...(emailIn && !channel.archived ? [{ label: emailInText.menuChannel, icon: 'envelope', onSelect: () => ops.open('email') } as const] : []),
    { separator: true },
    ...(manager ? [{ label: channel.archived ? menuText.unarchiveChannel : menuText.archiveChannel, icon: 'archive', onSelect: () => ops.open(channel.archived ? 'unarchive' : 'archive') } as const] : []),
    ...(canEdit ? [{ label: menuText.deleteChannel, icon: 'bin', disabled: !admin, onSelect: () => ops.open('delete') } as const] : []),
    { separator: true },
    ...(admin ? [{ label: menuText.addIntegrations, icon: 'addIntegration', onSelect: ops.integrations } as const] : []),
    { separator: true },
    ...(member ? [{ label: menuText.leaveChannel, icon: 'leave', onSelect: () => ops.open('leave') } as const] : []),
    { separator: true },
    { label: showClosed ? menuText.hideClosedThreads : menuText.showClosedThreads, icon: 'closeThread', onSelect: ops.toggleClosed },
  ];
}

// Twist's channel menu (sidebarChannelOverflowMenu), in its order and groups.
export function ChannelMenu({ channel, align = 'end', triggerClassName = 'icon-btn', trigger }: { channel: Channel; align?: 'start' | 'end' | 'right-start'; triggerClassName?: string; trigger?: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const meId = useStore((s) => s.me?.id);
  const users = useStore((s) => s.users);
  const { admin, manager, member, canEdit } = useChannelPower(channel);
  const [which, setWhich] = useState<Which>(null);
  const emailIn = useEmailInEnabled();
  const close = () => setWhich(null);
  const others = (channel.memberIds ?? []).filter((id) => id !== meId && users[id]?.role !== 'GUEST').length;
  const lastPrivate = !channel.public && member && others === 0;
  const [showClosed, setShowClosed] = useShowClosed(channel.id);
  const guest = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'GUEST' : false));
  const items = channelMenuEntries(channel, { admin, manager, member, canEdit, emailIn, showClosed, guest }, {
    open: setWhich,
    integrations: () => navigate('/w/' + channel.workspaceId + '/settings/integrations'),
    copyLink: () => void copyChannelLink(channel),
    favorite: () => void channelAction(channel.id, channel.favorited ? 'unfavorite' : 'favorite'),
    autoRead: () => void setChannelAutoRead(channel.id, !channel.autoReadDaily),
    notify: (level) => void setChannelNotify(channel.id, level),
    toggleClosed: () => setShowClosed(!showClosed),
  });
  const compact = items.filter((e, i, all) => !('separator' in e) || (i > 0 && i < all.length - 1 && !('separator' in all[i - 1])));
  const onChannel = location.pathname.includes('/ch/' + channel.id);
  const leaveTitle = lastPrivate ? channelText.leavePrivateChannelLastPersonTitle : channel.public ? channelText.leavePublicChannelTitle : channelText.leavePrivateChannelTitle;
  const leaveText = lastPrivate ? channelText.leavePrivateChannelLastPersonDescription : channel.public ? channelText.leavePublicChannelDescription : channelText.leavePrivateChannelDescription;
  return (
    <>
      <Menu label={menuText.buttonDescription} items={compact} align={align} triggerClassName={triggerClassName} trigger={trigger} />
      {which === 'edit' || which === 'members' ? <EditChannelDialog channel={channel} open onClose={close} tab={which === 'members' ? 'members' : 'edit'} /> : null}
      <ConfirmBox open={which === 'archive'} onClose={close} title={channelText.archiveChannelTitle} description={channelText.archiveChannelDescription} action={channelText.archiveChannelAction} onConfirm={() => void archiveChannel(channel.id, true)} />
      <ConfirmBox open={which === 'unarchive'} onClose={close} title={channelText.unarchiveChannelTitle} description={channelText.unarchiveChannelDescription} action={channelText.unarchiveChannelAction} onConfirm={() => void archiveChannel(channel.id, false)} />
      <ConfirmBox open={which === 'leave'} onClose={close} title={leaveTitle} description={leaveText} action={channelText.leaveChannelAction} destructive closeOnly={lastPrivate} onConfirm={() => { void channelAction(channel.id, 'leave'); if (onChannel && !channel.public) navigate('/w/' + channel.workspaceId + '/inbox'); }} />
      {which === 'email' ? <EmailInDialog open onClose={close} kind="channel" id={channel.id} /> : null}
      {which === 'delete' ? <DeleteChannelDialog channel={channel} open onClose={close} /> : null}
      {which === 'recurring' ? <RecurringThreadsDialog channel={channel} open onClose={close} /> : null}
      {which === 'templates' ? <TemplatesDialog open channelId={channel.id} onClose={close} /> : null}
    </>
  );
}

export function ArchivedFooter({ channel }: { channel: Channel }) {
  const { manager } = useChannelPower(channel);
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="channel-footer" role="status">
      <p><strong>{archivedText.strongText}</strong> <span className="muted">{manager ? archivedText.canArchiveSubText : archivedText.cannotArchiveSubText}</span></p>
      {manager && <button type="button" className="btn btn-primary btn-s" onClick={() => setConfirm(true)}>{archivedText.unarchiveToReplyButtonText}</button>}
      <ConfirmBox open={confirm} onClose={() => setConfirm(false)} title={channelText.unarchiveChannelTitle} description={channelText.unarchiveChannelDescription} action={channelText.unarchiveChannelAction} onConfirm={() => void archiveChannel(channel.id, false)} />
    </div>
  );
}


// The phone channel header's info sheet: the items under the details. Edit channel only for people who can edit.
export function channelInfoEntries(canEdit: boolean, ops: { edit: () => void }): MenuEntry[] {
  return [
    ...(canEdit ? [{ label: menuText.editChannel, icon: 'pencil', onSelect: ops.edit } as const] : []),
    { label: t('ui.dialog.close'), icon: 'close', onSelect: () => undefined },
  ];
}

// "About this channel" on phones: visibility, member count and the full description, in a bottom sheet.
// Kept mounted while closed, so Edit channel can open after the sheet has gone.
export function ChannelInfoSheet({ channel, canEdit, open, returnFocus, onClose }: { channel: Channel; canEdit: boolean; open: boolean; returnFocus?: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <>
      {open && (
        <ActionSheet
          open
          label={channel.name}
          title={<><ChannelIcon channel={channel} /><span>{channel.name}</span></>}
          entries={channelInfoEntries(canEdit, { edit: () => setEditing(true) })}
          returnFocus={returnFocus}
          onClose={onClose}
        >
          <p className="sheet-fact">{channel.public ? t('lists.publicChannel') : t('lists.privateChannel')}</p>
          <p className="sheet-fact">{t('members.count', { count: channel.memberIds?.length ?? 0 })}</p>
          {channel.description && <div className="sheet-desc"><LazyMarkdown content={channel.description} /></div>}
        </ActionSheet>
      )}
      {editing && <EditChannelDialog channel={channel} open onClose={() => setEditing(false)} />}
    </>
  );
}
