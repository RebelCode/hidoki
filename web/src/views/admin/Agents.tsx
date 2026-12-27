import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, ApiError } from '../../api/client.ts';
import type { Agent, Credential, Id } from '../../api/types.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { AuthorBadge, userBadge } from '../../ui/AiBadge.tsx';
import { Avatar } from '../../ui/Avatar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { Icon } from '../../ui/Icon.tsx';
import { EmptyState } from '../ListStates.tsx';
import { ReauthDialog } from '../settings/Account.tsx';
import { ConfirmDialog, CopyField, ResourceView, SaveStatus, Section, formatDate, useResource, useSaver } from '../settings/common.tsx';
import { EXPIRY_DAYS, expiryText, scopeSummary } from '../settings/credentials.ts';
import { AgentBudgetBadge, AgentBudgetDialog, WorkspaceBudget } from './Budgets.tsx';
import { AGENT_SCOPE_GROUPS, DEFAULT_AGENT_SCOPES, agentSummary, canCreateAgents, canManageAgent, ownerCantSee, ownerReachWarning, sortAgents } from './agents.ts';
import { t } from '../../i18n/index.ts';

type Reveal = { token: string; credential: Credential };
const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...list, v] : list.filter((x) => x !== v));

// Creating and rotating keys need a session confirmed in the last 10 minutes; ask, then carry on.
function useFresh() {
  const [retry, setRetry] = useState<(() => Promise<void>) | null>(null);
  const fresh = async (run: () => Promise<void>) => {
    try {
      await run();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'reauth_required') setRetry(() => run);
      else throw err;
    }
  };
  const dialog = (
    <ReauthDialog open={!!retry} onClose={() => setRetry(null)} onConfirmed={async () => {
      const run = retry;
      setRetry(null);
      await run?.().catch((err) => toast({ tone: 'error', message: errorMessage(err) }));
    }} />
  );
  return { fresh, dialog };
}

function NewAgentDialog({ ws, open, admin, onClose, onCreated }: { ws: Id; open: boolean; admin: boolean; onClose: () => void; onCreated: (a: Agent) => void }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const channels = useStore((s) => s.channels);
  const owners = useMemo(() => Object.values(users).filter((u) => !u.removed && !u.pending && u.kind !== 'agent' && !u.bot && u.role !== 'GUEST').sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const pickable = useMemo(() => Object.values(channels).filter((c) => !c.archived && (c.isMember || c.public)).sort((a, b) => a.name.localeCompare(b.name)), [channels]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [modelLabel, setModelLabel] = useState('');
  const [ownerId, setOwnerId] = useState<Id | undefined>(meId);
  const [channelIds, setChannelIds] = useState<Id[]>([]);
  const [avatar, setAvatar] = useState<{ fileId: string; url: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const owner = ownerId !== undefined ? users[ownerId] : undefined;
  const reachWarning = owner
    ? ownerReachWarning(owner.id === meId ? null : owner.name, channelIds.map((id) => channels[id]).filter((c) => !!c && ownerCantSee(c, owner)).map((c) => c!.name))
    : null;
  useEffect(() => {
    if (!open) return;
    setName('');
    setDescription('');
    setModelLabel('');
    setOwnerId(meId);
    setChannelIds([]);
    setAvatar(null);
    setError('');
  }, [open, meId]);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.type)) return setError(t('admin.agents.pickAPngJpeg'));
    if (file.size > 5 * 1024 * 1024) return setError(t('admin.agents.thatImageIsOver'));
    setUploading(true);
    try {
      const a = await api.upload(ws, file);
      if (a.fileId) setAvatar({ fileId: a.fileId, url: a.url });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setUploading(false);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const agent = await api.createAgent(ws, {
        name: name.trim(),
        description: description.trim() || undefined,
        modelLabel: modelLabel.trim() || undefined,
        ownerId: admin ? ownerId : undefined,
        avatarFileId: avatar?.fileId,
        channelIds,
      });
      onCreated(agent);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={t('admin.agents.newAgent')} className="dialog-agent">
      <form className="stack" onSubmit={submit}>
        <div className="avatar-edit">
          <Avatar user={{ id: 0, name: name.trim() || t('admin.agents.agent'), avatarUrl: avatar?.url ?? null }} size="xl" />
          <div className="stack-s">
            <label className="btn file-btn" aria-disabled={uploading}>
              <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" disabled={uploading} onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
              {uploading ? t('admin.agents.uploading') : avatar ? t('admin.agents.changeAvatar') : t('admin.agents.uploadAvatar')}
            </label>
            <span className="field-hint">{t('admin.agents.squareImagesWorkBest')}</span>
          </div>
        </div>
        <label className="field"><span className="field-label">{t('admin.agents.name')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('admin.agents.eGDocsBot')} maxLength={100} required autoFocus /></label>
        <div className={admin ? 'form-grid' : 'stack'}>
          <label className="field"><span className="field-label">{t('admin.agents.model')} <span className="muted small">{t('admin.agents.shownOnItsProfile')}</span></span><input className="input" value={modelLabel} onChange={(e) => setModelLabel(e.target.value)} placeholder={t('admin.agents.eGClaudeOpus')} maxLength={100} /></label>
          {admin && (
            <label className="field"><span className="field-label">{t('admin.agents.owner')}</span>
              <select className="input" value={ownerId ?? ''} onChange={(e) => setOwnerId(Number(e.target.value))}>
                {owners.map((u) => <option key={u.id} value={u.id}>{u.id === meId ? t('admin.agents.youSuffix', { name: u.name }) : u.name}</option>)}
              </select>
            </label>
          )}
        </div>
        <label className="field"><span className="field-label">{t('admin.agents.whatItDoes')}</span><textarea className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} placeholder={t('admin.agents.answersQuestionsAboutThe')} /></label>
        <fieldset className="choice-row">
          <legend className="field-label">{t('admin.agents.channels')} <span className="muted small">{t('admin.agents.itSeesOnlyThe')}</span></legend>
          {pickable.map((c) => (
            <label key={c.id} className="choice"><input type="checkbox" checked={channelIds.includes(c.id)} onChange={(e) => setChannelIds(toggle(channelIds, c.id, e.target.checked))} />#{c.name}</label>
          ))}
        </fieldset>
        {reachWarning && <p className="field-hint" role="status">{reachWarning}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('admin.agents.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || uploading || !name.trim()}>{busy ? t('admin.agents.creating') : t('admin.agents.createAgent')}</button>
        </div>
      </form>
    </Dialog>
  );
}

function KeysDialog({ agent, onClose }: { agent: Agent | null; onClose: () => void }) {
  const r = useResource(() => (agent ? api.agentKeys(agent.id) : Promise.resolve([] as Credential[])), [agent?.id]);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(DEFAULT_AGENT_SCOPES);
  const [days, setDays] = useState(90);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Reveal | null>(null);
  const [revoking, setRevoking] = useState<Credential | null>(null);
  const { fresh, dialog } = useFresh();
  useEffect(() => {
    setName('');
    setScopes(DEFAULT_AGENT_SCOPES);
    setDays(90);
    setCreated(null);
    setError('');
  }, [agent?.id]);
  if (!agent) return null;
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await fresh(async () => {
        const res = await api.createAgentKey(agent.id, { name: name.trim(), scopes, expiresInDays: days });
        setCreated(res);
        setName('');
        r.set((cur) => [...cur, res.credential]);
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const rotate = (c: Credential) => fresh(async () => {
    const res = await api.rotateAgentKey(agent.id, c.id);
    setCreated(res);
    r.set((cur) => [...cur.filter((x) => x.id !== c.id), res.credential]);
    toast({ message: t('admin.agents.rotatedTheOldKey', { name: c.name }) });
  }).catch((err) => toast({ tone: 'error', message: errorMessage(err) }));
  const revoke = async (c: Credential) => {
    await api.revokeAgentKey(agent.id, c.id);
    r.set((cur) => cur.filter((x) => x.id !== c.id));
    if (created?.credential.id === c.id) setCreated(null);
    toast({ message: t('admin.agents.revoked', { name: c.name }) });
  };
  const now = Date.now() / 1000;
  return (
    <Dialog open onClose={onClose} title={t('admin.agents.keysFor', { name: agent.name })} className="dialog-agent">
      <div className="stack">
        <p className="muted small">{t('admin.agents.theAgentSRuntime', { name: agent.name })}</p>
        {created && (
          <div className="reveal" role="status">
            <CopyField label={t('admin.agents.newKey', { name: created.credential.name })} value={created.token} hint={t('admin.agents.copyItNowYou')} />
            <div className="row-end"><button type="button" className="btn" onClick={() => setCreated(null)}>{t('admin.agents.done')}</button></div>
          </div>
        )}
        <ResourceView r={r} skeleton={2}>
          {(list) => list.length ? (
            <ul className="rows">
              {list.map((c) => (
                <li key={c.id} className="item-row">
                  <Icon name="lock" />
                  <div className="item-main">
                    <span className="item-title">{c.name}</span>
                    <span className="small">{scopeSummary(c)}</span>
                    <span className="muted small">{t('admin.agents.lastUsed', { expiryText: expiryText(c, now, formatDate) })} {c.lastUsedAt ? formatDate(c.lastUsedAt) : t('admin.agents.never')}</span>
                  </div>
                  <div className="item-actions">
                    <button type="button" className="btn btn-s" onClick={() => rotate(c)}>{t('admin.agents.rotate')}</button>
                    <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRevoking(c)}>{t('admin.agents.revoke')}</button>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="muted small">{t('admin.agents.noKeysYetCreate')}</p>}
        </ResourceView>
        <form className="stack agent-key-form" onSubmit={create} aria-label={t('admin.agents.newAgentKey')}>
          <h3 className="field-label">{t('admin.agents.newKey2')}</h3>
          <div className="form-grid">
            <label className="field"><span className="field-label">{t('admin.agents.name')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('admin.agents.eGProductionRuntime')} maxLength={100} required /></label>
            <label className="field"><span className="field-label">{t('admin.agents.expiresAfter')}</span>
              <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>{EXPIRY_DAYS.map((d) => <option key={d} value={d}>{d === 365 ? t('admin.agents.n1Year') : t('admin.agents.days', { d })}</option>)}</select>
            </label>
          </div>
          {AGENT_SCOPE_GROUPS.map((g) => (
            <fieldset key={g.title} className="choice-row">
              <legend className="field-label">{g.title}</legend>
              {g.scopes.map((s) => (
                <label key={s.scope} className="choice"><input type="checkbox" checked={scopes.includes(s.scope)} onChange={(e) => setScopes(toggle(scopes, s.scope, e.target.checked))} />{s.label}</label>
              ))}
            </fieldset>
          ))}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row-end">
            <button type="button" className="btn" onClick={onClose}>{t('admin.agents.close')}</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || !scopes.length}>{busy ? t('admin.agents.creating') : t('admin.agents.createKey')}</button>
          </div>
        </form>
      </div>
      <ConfirmDialog open={!!revoking} title={t('admin.agents.revoke2', { value: revoking?.name ?? '' })} confirmLabel={t('admin.agents.revoke')} danger onClose={() => setRevoking(null)} onConfirm={() => revoke(revoking!)}>
        {t('admin.agents.anythingUsingThisKey')}
      </ConfirmDialog>
      {dialog}
    </Dialog>
  );
}

function MemberCreation({ ws, value, onChange }: { ws: Id; value: boolean; onChange: (v: boolean) => void }) {
  const saver = useSaver(async (v: boolean) => onChange((await api.updateAgentSettings(ws, v)).membersCanCreateAgents));
  return (
    <label className="choice">
      <input type="checkbox" checked={value} onChange={(e) => void saver.run(e.target.checked)} />
      {t('admin.agents.letMembersCreateAgents')} <SaveStatus state={saver.state} error={saver.error} />
    </label>
  );
}

export function Agents({ ws, admin }: { ws: Id; admin: boolean }) {
  const r = useResource(() => api.agents(ws), [ws]);
  const settings = useResource(() => api.agentSettings(ws), [ws]);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const myRole = meId !== undefined ? users[meId]?.role : undefined;
  const [creating, setCreating] = useState(false);
  const [keysFor, setKeysFor] = useState<Agent | null>(null);
  const [pausing, setPausing] = useState<Agent | null>(null);
  const [budgetFor, setBudgetFor] = useState<Agent | null>(null);
  const membersAllowed = !!settings.data?.membersCanCreateAgents;
  const mayCreate = canCreateAgents(myRole, membersAllowed);

  const setStatus = async (a: Agent, status: Agent['status']) => {
    const next = await api.updateAgent(a.id, { status });
    r.set((cur) => cur.map((x) => (x.id === a.id ? next : x)));
    toast({ message: status === 'paused' ? t('admin.agents.paused2', { name: a.name }) : t('admin.agents.backOn', { name: a.name }) });
  };

  return (
    <div className="stack-l">
      <Section
        title={t('admin.agents.agents')}
        description={t('admin.agents.aiTeammatesThatPost')}
        action={mayCreate ? <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}><Icon name="plus" /><span>{t('admin.agents.newAgent')}</span></button> : undefined}
      >
        {admin && settings.data && (
          <div className="agent-policy"><MemberCreation ws={ws} value={membersAllowed} onChange={(v) => settings.set(() => ({ membersCanCreateAgents: v }))} /></div>
        )}
        <ResourceView r={r}>
          {(list) => list.length ? (
            <ul className="rows">
              {sortAgents(list).map((a) => {
                const manage = canManageAgent(a, meId, admin);
                const owner = a.ownerId != null ? users[a.ownerId]?.name : undefined;
                return (
                  <li key={a.id} className={'item-row' + (a.status === 'paused' ? ' is-paused' : '')}>
                    <Avatar user={a.user} size="l" />
                    <div className="item-main">
                      <span className="item-title">{a.name} <AuthorBadge kind={userBadge(a.user)} />{a.status === 'paused' && <span className="badge">{t('admin.agents.paused')}</span>}{manage && <AgentBudgetBadge agent={a} />}</span>
                      {a.description && <span className="small">{a.description}</span>}
                      <span className="muted small">{agentSummary(a, owner, formatDate)}</span>
                    </div>
                    {manage && (
                      <div className="item-actions">
                        <button type="button" className="btn btn-s" onClick={() => setKeysFor(a)}>{t('admin.agents.keys')}</button>
                        <button type="button" className="btn btn-s" onClick={() => setBudgetFor(a)}>{t('admin.agents.budget')}</button>
                        {a.status === 'paused'
                          ? <button type="button" className="btn btn-s" onClick={() => setStatus(a, 'active').catch((e) => toast({ tone: 'error', message: errorMessage(e) }))}>{t('admin.agents.resume')}</button>
                          : <button type="button" className="btn btn-s" onClick={() => setPausing(a)}>{t('admin.agents.pause')}</button>}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState title={t('admin.agents.noAgentsYet')}>
              {mayCreate ? t('admin.agents.createOneToGive') : t('admin.agents.askAWorkspaceAdmin')}
            </EmptyState>
          )}
        </ResourceView>
      </Section>
      <WorkspaceBudget ws={ws} admin={admin} />
      <NewAgentDialog ws={ws} open={creating} admin={admin} onClose={() => setCreating(false)} onCreated={(a) => {
        r.set((cur) => [...cur, a]);
        toast({ message: t('admin.agents.createdAddAKey', { name: a.name }) });
        setKeysFor(a);
      }} />
      <KeysDialog agent={keysFor} onClose={() => setKeysFor(null)} />
      <AgentBudgetDialog agent={budgetFor} onClose={() => setBudgetFor(null)} />
      <ConfirmDialog open={!!pausing} title={t('admin.agents.pause2', { value: pausing?.name ?? '' })} confirmLabel={t('admin.agents.pause')} onClose={() => setPausing(null)} onConfirm={() => setStatus(pausing!, 'paused')}>
        {t('admin.agents.itStopsGettingMentions')}
      </ConfirmDialog>
    </div>
  );
}
