import { lazy, Suspense, useEffect, useRef, type ReactNode } from 'react';
import { useBackClose } from '../../lib/backStack.ts';
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router';
import type { Id } from '../../api/types.ts';
import { BRAND } from '../../brand.ts';
import { getState, useStore } from '../../store/store.ts';
import { Avatar } from '../../ui/Avatar.tsx';
import { Icon, type IconName } from '../../ui/Icon.tsx';
import { WorkspaceMark } from '../../ui/WorkspaceMark.tsx';
import { getSupportEmail } from '../../lib/support.ts';
import { t } from '../../i18n/index.ts';

const AccountPanes = lazy(() => import('./Account.tsx').then((m) => ({ default: m.AccountPanes })));
const WorkspacePanes = lazy(() => import('../admin/WorkspaceSettings.tsx').then((m) => ({ default: m.WorkspacePanes })));

interface Item {
  to: string;
  label: string;
  icon: ReactNode;
  // Other paths that show this pane (old links and sub-pages).
  also?: string[];
}

const glyph = (name: IconName) => <Icon name={name} />;

function accountItems(): Item[] {
  return [
    { to: '/settings', label: t('settings.dialog.account'), icon: <AccountGlyph />, also: ['/settings/password'] },
    { to: '/settings/preferences', label: t('settings.account.preferences'), icon: glyph('sliders') },
    { to: '/settings/profile', label: t('settings.account.profile'), icon: glyph('userCircle') },
    { to: '/settings/notifications', label: t('settings.account.notifications'), icon: glyph('bell') },
    { to: '/settings/dnd', label: t('settings.account.doNotDisturb'), icon: glyph('moon'), also: ['/settings/away'] },
    { to: '/settings/tokens', label: t('settings.account.apiTokens'), icon: glyph('key') },
    { to: '/settings/blocked', label: t('safety.blockedUsers'), icon: glyph('block') },
    { to: '/settings/apps', label: t('settings.account.connectedApps'), icon: glyph('plug') },
    { to: '/settings/shortcuts', label: t('settings.account.keyboardShortcuts'), icon: glyph('keyboard') },
    { to: '/settings/import', label: t('settings.account.importMyTwistDms'), icon: glyph('download') },
  ];
}

// billing: the server sends readOnly on a workspace only when hosted billing is on.
function workspaceItems(ws: Id, admin: boolean, billing: boolean): Item[] {
  const base = '/w/' + ws + '/settings';
  const all: (Item & { adminOnly?: boolean })[] = [
    { to: base, label: t('admin.workspaceSettings.general'), icon: <WorkspaceGlyph ws={ws} /> },
    { to: base + '/members', label: t('settings.dialog.membersAndGroups'), icon: glyph('users'), also: [base + '/groups'] },
    { to: base + '/integrations', label: t('admin.workspaceSettings.integrations'), icon: glyph('addIntegration'), adminOnly: true },
    { to: base + '/security', label: t('admin.workspaceSettings.security'), icon: glyph('shield'), adminOnly: true },
    { to: base + '/agents', label: t('admin.workspaceSettings.agents'), icon: glyph('robot') },
    { to: base + '/approvals', label: t('admin.workspaceSettings.approvals'), icon: glyph('doneCircle'), adminOnly: true },
    { to: base + '/channels', label: t('admin.workspaceSettings.channels'), icon: glyph('hash'), adminOnly: true },
    ...(billing ? [{ to: base + '/billing', label: t('billing.title'), icon: glyph('card'), adminOnly: true }] : []),
    { to: base + '/import', label: t('admin.workspaceSettings.importFromTwist'), icon: glyph('download'), adminOnly: true },
    { to: base + '/twist-sync', label: t('admin.workspaceSettings.twistSync'), icon: glyph('sync') },
    { to: base + '/reports', label: t('safety.reports'), icon: glyph('flag'), adminOnly: true },
    { to: base + '/audit', label: t('admin.workspaceSettings.auditLog'), icon: glyph('file'), adminOnly: true },
  ];
  return all.filter((i) => admin || !i.adminOnly);
}

function AccountGlyph() {
  const me = useStore((s) => s.me);
  return me ? <Avatar user={me} size="s" noAway /> : <Icon name="user" />;
}

function WorkspaceGlyph({ ws }: { ws: Id }) {
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === ws));
  return <WorkspaceMark workspace={workspace} small />;
}

// Which item a path belongs to: an exact match, an alias, or the longest item path it sits under.
function activeItem(items: Item[], pathname: string): Item | undefined {
  const path = pathname.replace(/\/+$/, '');
  const exact = items.find((i) => i.to === path || i.also?.includes(path));
  if (exact) return exact;
  return items.filter((i) => path.startsWith(i.to + '/') || i.also?.some((a) => path.startsWith(a + '/'))).sort((a, b) => b.to.length - a.to.length)[0];
}

// Twist's settings: one dialog over the app. The left column lists your account's panes under your email and the
// team's under its name; the chosen pane sits on the right under its title and a close ×.
export function SettingsDialog({ ws, onClose }: { ws: Id | undefined; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const me = useStore((s) => s.me);
  const supportEmail = getSupportEmail();
  const workspace = useStore((s) => (ws === undefined ? undefined : s.workspaces.find((w) => w.id === ws)));
  const admin = workspace?.role === 'ADMIN';
  const account = accountItems();
  const team = workspace ? workspaceItems(workspace.id, admin, workspace.readOnly !== undefined) : [];
  const active = activeItem([...account, ...team], pathname);
  const inTeam = !!active && team.includes(active);
  const title = active?.label ?? t('settings.dialog.settings');
  useBackClose(true, onClose);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) {
      d.showModal();
      d.querySelector<HTMLElement>('.sd-link.is-active')?.focus();
    }
  }, []);
  // Phones show the panes as one scrolling strip: keep the chosen one in view.
  useEffect(() => {
    ref.current?.querySelector('.sd-link.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  }, [active?.to]);
  useEffect(() => {
    const before = document.title;
    document.title = t('settings.dialog.documentTitle', { pane: title, name: BRAND.name });
    return () => { document.title = before; };
  }, [title]);
  // A team pane for a team you're not in (or no team at all) falls back to your account.
  useEffect(() => {
    if (/^\/w\/\d+\/settings/.test(pathname) && !workspace && getState().workspaces.length) navigate('/settings', { replace: true });
  }, [pathname, workspace, navigate]);

  const link = (i: Item) => (
    <li key={i.to}>
      <Link to={i.to} replace className={'sd-link' + (i === active ? ' is-active' : '')} aria-current={i === active ? 'page' : undefined}>
        <span className="sd-link-icon" aria-hidden="true">{i.icon}</span>
        <span className="sd-link-label">{i.label}</span>
      </Link>
    </li>
  );

  return (
    <dialog
      ref={ref}
      className="settings-dialog"
      aria-labelledby="sd-title"
      onCancel={(e) => { if (e.target !== e.currentTarget) return; e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
    >
      <nav className="sd-side" aria-label={t('settings.dialog.settings')}>
        <h2 className="sd-heading">{t('settings.dialog.settings')}</h2>
        <h3 className="sd-group" title={me?.email}>{me?.email}</h3>
        <ul className="sd-list">{account.map(link)}</ul>
        {workspace && (
          <>
            <h3 className="sd-group" title={workspace.name}>{workspace.name}</h3>
            <ul className="sd-list">{team.map(link)}</ul>
          </>
        )}
        {supportEmail && <p className="sd-support"><a href={`mailto:${supportEmail}`}>{t('safety.contactSupport')}</a></p>}
      </nav>
      <section className="sd-main" aria-labelledby="sd-title">
        <header className="sd-head">
          <h1 id="sd-title" className="sd-title">{title}</h1>
          <button type="button" className="icon-btn sd-close" onClick={onClose} aria-label={t('ui.dialog.close')} title={t('ui.dialog.close')}><Icon name="close" /></button>
        </header>
        <div className="sd-body">
          {inTeam && !admin && <p className="banner banner-info">{t('admin.workspaceSettings.onlyWorkspaceAdminsCan')}</p>}
          <Suspense fallback={<div className="sd-loading" aria-busy="true" />}>
            <Routes>
              <Route path="/settings/*" element={<AccountPanes />} />
              <Route path="/w/:ws/settings/*" element={workspace ? <WorkspacePanes ws={workspace.id} admin={admin} /> : null} />
            </Routes>
          </Suspense>
        </div>
      </section>
    </dialog>
  );
}
