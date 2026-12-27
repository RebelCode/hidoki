import { useEffect, useId, useState, type ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router';
import { request } from '../api/client.ts';
import type { Id, Workspace } from '../api/types.ts';
import { BRAND } from '../brand.ts';
import { hotkeyCaps, requestOverview } from '../lib/hotkeys.ts';
import { MenuKeys } from '../ui/Menu.tsx';
import { requestTour } from '../lib/tour.ts';
import { invitableRoles } from '../lib/invitePolicy.ts';
import { InviteDialog } from './lazyDialogs.ts';
import { errorMessage, logout, toast } from '../store/actions.ts';
import { setState } from '../store/store.ts';
import { useStore } from '../store/store.ts';
import { AppearanceControl } from '../ui/AppearanceControl.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import { WorkspaceMark } from '../ui/WorkspaceMark.tsx';
import { Popover } from '../ui/Popover.tsx';
import { settingsState } from './settings/open.ts';
import { WorkspaceAppearanceDialog } from './admin/WorkspaceAppearance.tsx';
import { t } from '../i18n/index.ts';

export function workspaceMenuText(name: string) {
  return {
    current: t('workspaceMenu.currentlyViewingTheTeam', { name }),
    switchTo: t('workspaceMenu.switchToTheTeam', { name }),
  };
}

export async function versionLine(): Promise<string> {
  try {
    const h = await request<{ schemaVersion?: number }>('GET', '/health');
    return h.schemaVersion ? t('workspaceMenu.versionWithSchema', { name: BRAND.name, schema: String(h.schemaVersion) }) : t('workspaceMenu.version', { name: BRAND.name });
  } catch {
    return t('workspaceMenu.version', { name: BRAND.name });
  }
}

export function CreateTeamDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const navigate = useNavigate();
  useEffect(() => {
    if (open) {
      setName('');
      setError('');
    }
  }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title={t('workspaceMenu.createNewTeam')}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const { workspace } = await request<{ workspace: Workspace }>('POST', '/workspaces', { name: name.trim() });
            setState((s) => ({ ...s, workspaces: [...s.workspaces.filter((w) => w.id !== workspace.id), workspace] }));
            onClose();
            navigate('/w/' + workspace.id + '/inbox');
          } catch (err) {
            setError(errorMessage(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field">
          <span className="field-label">{t('workspaceMenu.teamName')}</span>
          <input className="input" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} autoFocus required />
        </label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>{busy ? t('workspaceMenu.creating') : t('workspaceMenu.createTeam')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// Copies the version line, as the workspace menu's footer does.
export async function copyVersionLine(known: string): Promise<void> {
  const line = known || (await versionLine());
  try {
    await navigator.clipboard.writeText(line);
    toast({ message: t('workspaceMenu.versionNumberCopied') });
  } catch {
    toast({ message: line });
  }
}

// The teams with the current one checked. This list and the items below are shared by the workspace menu and the phone You page.
export function WorkspaceList({ ws, onPick, children }: { ws: Id; onPick?: () => void; children?: ReactNode }) {
  const workspaces = useStore((s) => s.workspaces);
  const members = useStore((s) => Object.values(s.users).filter((u) => !u.removed && !u.pending && !u.bot).length);
  return (
    <ul className="menu-list">
      {workspaces.map((w) => {
        const text = workspaceMenuText(w.name);
        const current = w.id === ws;
        return (
          <li key={w.id}>
            <NavLink className={'menu-item ws-menu-team' + (current ? ' is-current' : '')} to={'/w/' + w.id + '/inbox'} title={current ? text.current : text.switchTo} aria-current={current ? 'true' : undefined} onClick={onPick}>
              <WorkspaceMark workspace={w} />
              <span className="ws-menu-team-text">
                <span className="ws-menu-name">{w.name}</span>
                {current && members > 0 && <span className="ws-menu-sub">{t('members.count', { count: members })}</span>}
              </span>
              {current && <Icon name="check" label={t('workspaceMenu.currentTeam')} />}
            </NavLink>
          </li>
        );
      })}
      {children}
    </ul>
  );
}

export function CreateTeamItem({ onCreate }: { onCreate: () => void }) {
  return <li><button type="button" className="menu-item" onClick={onCreate}><Icon name="plus" />{t('workspaceMenu.createNewTeamItem')}</button></li>;
}

// Invite people, shown only to someone who can invite.
export function InviteItem({ ws, onInvite }: { ws: Id; onInvite: () => void }) {
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === ws));
  if (invitableRoles(workspace).length === 0) return null;
  return <li><button type="button" className="menu-item" onClick={onInvite}><Icon name="addMember" />{t('workspaceMenu.inviteYourTeam')}</button></li>;
}

// Settings & members and Your account. Both open the settings dialog over the page you're on.
export function WorkspaceSettingsItem({ ws, onPick }: { ws: Id; onPick?: () => void }) {
  return <li><NavLink className="menu-item" to={'/w/' + ws + '/settings'} state={settingsState()} onClick={onPick}><Icon name="settings" /><span className="ws-menu-name">{t('workspaceMenu.settingsMembers')}</span><MenuKeys keys={hotkeyCaps('settings')} /></NavLink></li>;
}

export function AccountItem({ onPick }: { onPick?: () => void }) {
  return <li><NavLink className="menu-item" to="/settings" state={settingsState()} onClick={onPick}><Icon name="user" />{t('workspaceMenu.yourAccount')}</NavLink></li>;
}

// compact: the phone top bar's logo button, which opens the same menu.
export function WorkspaceMenu({ ws, onNavigate, compact }: { ws: Id; onNavigate?: () => void; compact?: boolean }) {
  const workspaces = useStore((s) => s.workspaces);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [appearance, setAppearance] = useState(false);
  const [version, setVersion] = useState('');
  const appearanceId = useId();
  const email = useStore((s) => s.me?.email);
  const workspace = workspaces.find((w) => w.id === ws);
  const admin = workspace?.role === 'ADMIN';
  useEffect(() => {
    if (open && !version) void versionLine().then(setVersion);
  }, [open, version]);
  const close = () => {
    setOpen(false);
    onNavigate?.();
  };
  return (
    <>
      <button type="button" data-popover-trigger className={compact ? 'icon-btn ws-logo-btn' : 'ws-button'} onClick={() => setOpen((m) => !m)} aria-expanded={open} aria-haspopup="menu" aria-label={t('workspaceMenu.settingsSwitchTeams2', { value: (workspace?.name ?? BRAND.name) })} title={t('workspaceMenu.settingsSwitchTeams')}>
        <WorkspaceMark workspace={workspace ?? { name: BRAND.name }} />
        {!compact && <span className="ws-name">{workspace?.name ?? BRAND.name}</span>}
        {!compact && <Icon name="chevron" />}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} floating={compact} placement="down" className="menu-popover ws-menu" label={t('workspaceMenu.workspaceMenu')}>
        {/* The order every Hidoki app uses: the teams, settings, invite, create, Appearance, account items, version. The web adds your email and Sign out on top. */}
        {email && (
          <div className="ws-menu-account">
            <span className="ws-menu-email">{email}</span>
            <button type="button" className="icon-btn" onClick={() => void logout()} aria-label={t('workspaceMenu.logOut')} title={t('workspaceMenu.logOut')}><Icon name="logout" /></button>
          </div>
        )}
        <WorkspaceList ws={ws} onPick={close} />
        <ul className="menu-list">
          <WorkspaceSettingsItem ws={ws} onPick={close} />
          <InviteItem ws={ws} onInvite={() => { setOpen(false); setInviting(true); }} />
          {admin && <li><button type="button" className="menu-item" onClick={() => { setOpen(false); setAppearance(true); }}><Icon name="palette" />{t('workspaceMenu.workspaceAppearance')}</button></li>}
          <CreateTeamItem onCreate={() => { setOpen(false); setCreating(true); }} />
        </ul>
        <ul className="menu-list">
          <li className="ws-menu-appearance">
            <Icon name="contrast" />
            <span className="ws-menu-name" id={appearanceId}>{t('appearance.label')}</span>
            <AppearanceControl labelledBy={appearanceId} />
          </li>
          <AccountItem onPick={close} />
          <li><button type="button" className="menu-item" onClick={() => { setOpen(false); requestOverview(); }}><Icon name="keyboard" /><span className="ws-menu-name">{t('workspaceMenu.keyboardShortcuts')}</span><MenuKeys keys={hotkeyCaps('overview')} /></button></li>
          <li><button type="button" className="menu-item" onClick={() => { setOpen(false); requestTour(); }}><Icon name="help" /><span className="ws-menu-name">{t('workspaceMenu.takeTheTour')}</span></button></li>
        </ul>
        <div className="ws-menu-foot">
          <button type="button" className="link-btn ws-menu-version" title={t('workspaceMenu.copyVersionNumber')} onClick={() => {
            setOpen(false);
            void copyVersionLine(version);
          }}>{version || t('workspaceMenu.copyVersionNumber')}</button>
        </div>
      </Popover>
      <CreateTeamDialog open={creating} onClose={() => setCreating(false)} />
      <InviteDialog open={inviting} onClose={() => setInviting(false)} ws={ws} />
      {admin && <WorkspaceAppearanceDialog ws={ws} open={appearance} onClose={() => setAppearance(false)} />}
    </>
  );
}
