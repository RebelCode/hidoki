import { ReportsPane } from './Reports.tsx';
import { useState } from 'react';
import { Link, Navigate, Route, Routes } from 'react-router';
import { api } from '../../api/client.ts';
import type { Id } from '../../api/types.ts';
import { BRAND } from '../../brand.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { setState, useStore } from '../../store/store.ts';
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx';
import { PasswordConfirmDialog } from '../../ui/PasswordConfirmDialog.tsx';
import { Icon } from '../../ui/Icon.tsx';
import { Section } from '../settings/common.tsx';
import { AccentField, Logo, WorkspaceNameField } from './WorkspaceAppearance.tsx';
import { AiSetting } from './AiSetting.tsx';
import { Agents } from './Agents.tsx';
import { BillingPane } from './Billing.tsx';
import { ApprovalPolicies } from './ApprovalPolicies.tsx';
import { AuditLog } from './Audit.tsx';
import { ChannelsAdmin } from './Channels.tsx';
import { Groups } from './Groups.tsx';
import { ImportFromTwist } from './Import.tsx';
import { Integrations } from './Integrations.tsx';
import { WebhookDeliveries } from './WebhookDeliveries.tsx';
import { InviteLinkBar, Members } from './Members.tsx';
import { TwistSync } from './TwistSync.tsx';
import { t } from '../../i18n/index.ts';

// Twist's General settings end with a Leave team section; the strings are Twist's.
function LeaveTeam({ ws }: { ws: Id }) {
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === ws));
  const meId = useStore((s) => s.me?.id);
  const admins = useStore((s) => Object.values(s.users).filter((u) => u.role === 'ADMIN' && !u.bot).length);
  const [asking, setAsking] = useState(false);
  const name = workspace?.name ?? BRAND.name;
  const onlyAdmin = workspace?.role === 'ADMIN' && admins <= 1;
  const leave = async () => {
    if (meId == null) return;
    try {
      await api.removeMember(ws, meId);
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
      throw e;
    }
    window.location.assign('/');
  };
  return (
    <div className="sd-sub">
      <h3 className="item-title">{t('admin.workspaceSettings.leaveTeam')}</h3>
      <p className="muted">{t('admin.workspaceSettings.byLeavingYouLl', { name })}</p>
      {onlyAdmin ? (
        <p className="muted small">{t('admin.workspaceSettings.youCanTBe')}</p>
      ) : (
        <div className="row"><button type="button" className="btn btn-danger" onClick={() => setAsking(true)}>{t('admin.workspaceSettings.leaveTeam')}</button></div>
      )}
      <ConfirmDialog open={asking} onClose={() => setAsking(false)} onConfirm={leave} destructive title={t('admin.workspaceSettings.leaveTeam')}
        description={t('admin.workspaceSettings.areYouSureYou', { name })}
        confirmLabel={t('admin.workspaceSettings.leaveTeam')} />
    </div>
  );
}

// Twist's Delete team: permanent, confirmed with the password, and it leaves nobody in the team.
function DeleteTeam({ ws }: { ws: Id }) {
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === ws));
  const [asking, setAsking] = useState(false);
  const name = workspace?.name ?? BRAND.name;
  const remove = async (password: string | undefined) => {
    await api.deleteWorkspace(ws, password);
    window.location.assign('/');
  };
  return (
    <div className="sd-sub">
      <h3 className="item-title">{t('admin.workspaceSettings.deleteTeam', { name })}</h3>
      <p className="muted">{t('admin.workspaceSettings.thisWillImmediatelyAnd')} <strong>{name}</strong> {t('admin.workspaceSettings.teamAndItsData')}</p>
      <div className="row"><button type="button" className="btn btn-danger" onClick={() => setAsking(true)}>{t('admin.workspaceSettings.deleteTeam', { name })}</button></div>
      <PasswordConfirmDialog open={asking} onClose={() => setAsking(false)} title={t('admin.workspaceSettings.deleteTeam', { name })} confirmLabel={t('admin.workspaceSettings.deleteTeam', { name })}
        wrongPassword={t('admin.workspaceSettings.couldnTDeleteThe')} onConfirm={remove}>
        <p>{t('admin.workspaceSettings.areYouSureYou2')} <strong>{name}</strong> {t('admin.workspaceSettings.teamPermanently')}</p>
        <p>{t('admin.workspaceSettings.thisWillImmediatelyDelete')}</p>
      </PasswordConfirmDialog>
    </div>
  );
}

// Twist's Security settings: who may invite people and guests, and who may install integrations;
// then whether posts show link previews, which has the server fetch the pages people link to.
type SecurityKey = 'preventInviting' | 'preventGuests' | 'preventIntegrations' | 'linkPreviews';

// Link previews are on unless the workspace says otherwise; the prevent switches are off unless set.
const settingOn = (workspace: Partial<Record<SecurityKey, boolean>> | undefined, key: SecurityKey) =>
  key === 'linkPreviews' ? workspace?.linkPreviews !== false : !!workspace?.[key];

function Security({ ws }: { ws: Id }) {
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === ws));
  const [busy, setBusy] = useState<null | SecurityKey>(null);
  const toggle = async (key: SecurityKey) => {
    if (!workspace) return;
    setBusy(key);
    try {
      const saved = await api.updateWorkspace(ws, { [key]: !settingOn(workspace, key) });
      setState((s) => ({ ...s, workspaces: s.workspaces.map((w) => (w.id === ws ? { ...w, ...saved, role: w.role } : w)) }));
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };
  const rows = [
    { key: 'preventInviting' as const, title: t('admin.workspaceSettings.preventMembersFromInviting'), on: t('admin.workspaceSettings.thisDisablesTheInvite'), off: t('admin.workspaceSettings.membersCanInvite') },
    { key: 'preventGuests' as const, title: t('admin.workspaceSettings.preventMembersFromInviting2'), on: t('admin.workspaceSettings.thisPreventsAnyoneFrom'), off: t('admin.workspaceSettings.membersCanAddGuests') },
    { key: 'preventIntegrations' as const, title: t('admin.workspaceSettings.preventMembersFromInstalling'), on: t('admin.workspaceSettings.thisPreventsAnyMembers'), off: t('admin.workspaceSettings.membersCanInstall') },
    { key: 'linkPreviews' as const, title: t('admin.workspaceSettings.linkPreviews'), on: t('admin.workspaceSettings.linkPreviewsHint'), off: t('admin.workspaceSettings.linkPreviewsHint') },
  ];
  return (
    <section className="sd-block" aria-label={t('admin.workspaceSettings.security')}>
      {rows.map((r) => (
        <div key={r.key} className="sd-setting">
          <span className="item-title" id={'sec-' + r.key}>{r.title}</span>
          <span className="sd-switch">
            <button type="button" role="switch" aria-checked={settingOn(workspace, r.key)} aria-labelledby={'sec-' + r.key} className="switch" disabled={busy !== null} onClick={() => void toggle(r.key)} />
            <span aria-hidden="true">{settingOn(workspace, r.key) ? t('settings.dialog.on') : t('settings.dialog.off')}</span>
          </span>
          <span className="muted">{settingOn(workspace, r.key) ? r.on : r.off}</span>
        </div>
      ))}
      <AiSetting ws={ws} />
    </section>
  );
}

function General({ ws, admin }: { ws: Id; admin: boolean }) {
  const [exporting, setExporting] = useState(false);
  const exportZip = async () => {
    setExporting(true);
    try {
      const url = URL.createObjectURL(await api.exportWorkspace(ws));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${BRAND.slug}-workspace-${ws}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    } finally {
      setExporting(false);
    }
  };
  return (
    <>
      {admin && (
        <section className="sd-block" aria-label={t('admin.workspaceSettings.general')}>
          <Logo ws={ws} />
          <WorkspaceNameField ws={ws} />
          <AccentField ws={ws} />
        </section>
      )}
      {admin && <Section title={t('admin.workspaceSettings.export')} description={t('admin.workspaceSettings.downloadsAZipOf')}>
        <div className="row"><button type="button" className="btn" onClick={() => void exportZip()} disabled={exporting}><Icon name="download" />{exporting ? t('admin.workspaceSettings.exporting') : t('admin.workspaceSettings.exportWhatYouCan')}</button></div>
      </Section>}
      <Section title={t('admin.workspaceSettings.dangerZone')}>
        <LeaveTeam ws={ws} />
        {admin && <DeleteTeam ws={ws} />}
      </Section>
    </>
  );
}

// Twist's Members & Groups pane: Members (N) and Groups as a segmented control over the list.
function MembersAndGroups({ ws, admin, tab }: { ws: Id; admin: boolean; tab: 'members' | 'groups' }) {
  const count = useStore((s) => Object.values(s.users).filter((u) => !u.removed).length);
  const base = '/w/' + ws + '/settings';
  return (
    <div className="stack-l">
      <InviteLinkBar ws={ws} admin={admin} />
      {admin && (
        <nav className="seg sd-tabs" aria-label={t('settings.dialog.membersAndGroups')}>
          <Link to={base + '/members'} replace className={'seg-item' + (tab === 'members' ? ' is-active' : '')} aria-current={tab === 'members' ? 'page' : undefined}>{t('settings.dialog.membersCount', { length: count })}</Link>
          <Link to={base + '/groups'} replace className={'seg-item' + (tab === 'groups' ? ' is-active' : '')} aria-current={tab === 'groups' ? 'page' : undefined}>{t('admin.workspaceSettings.groups')}</Link>
        </nav>
      )}
      {tab === 'groups' && admin ? <Groups ws={ws} /> : <Members ws={ws} admin={admin} />}
    </div>
  );
}

export function WorkspacePanes({ ws, admin }: { ws: Id; admin: boolean }) {
  const base = `/w/${ws}/settings`;
  return (
    <Routes>
      <Route index element={<General ws={ws} admin={admin} />} />
      <Route path="members" element={<MembersAndGroups ws={ws} admin={admin} tab="members" />} />
      <Route path="groups" element={<MembersAndGroups ws={ws} admin={admin} tab="groups" />} />
      <Route path="agents" element={<Agents ws={ws} admin={admin} />} />
      {admin && <Route path="security" element={<Security ws={ws} />} />}
      {admin && <Route path="approvals" element={<ApprovalPolicies ws={ws} />} />}
      {admin && <Route path="channels" element={<ChannelsAdmin ws={ws} />} />}
      {admin && <Route path="integrations" element={<Integrations ws={ws} />} />}
      {admin && <Route path="integrations/:endpointId" element={<WebhookDeliveries ws={ws} />} />}
      {admin && <Route path="billing" element={<BillingPane ws={ws} />} />}
      {admin && <Route path="import" element={<ImportFromTwist ws={ws} />} />}
      <Route path="twist-sync" element={<TwistSync ws={ws} admin={admin} />} />
      {admin && <Route path="reports" element={<ReportsPane ws={ws} />} />}
      {admin && <Route path="audit" element={<AuditLog ws={ws} />} />}
      <Route path="*" element={<Navigate to={base} replace />} />
    </Routes>
  );
}
