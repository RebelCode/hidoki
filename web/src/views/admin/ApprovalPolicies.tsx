import { useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client.ts';
import type { ApprovalPolicy, ApprovalPolicyKind, Id } from '../../api/types.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Icon } from '../../ui/Icon.tsx';
import { EmptyState } from '../ListStates.tsx';
import { approversText, POLICY_KINDS, policyAddedText, policyRemoveTitle } from '../approvals.ts';
import { ConfirmDialog, ResourceView, Section, useResource } from '../settings/common.tsx';
import { t } from '../../i18n/index.ts';

// Admins choose what agents must ask about (posting, deleting, moving, channel changes, invites),
// where, and who decides.
export function ApprovalPolicies({ ws }: { ws: Id }) {
  const r = useResource(() => api.approvalPolicies(ws), [ws]);
  const channels = useStore((s) => s.channels);
  const users = useStore((s) => s.users);
  const groups = useStore((s) => s.groups);
  const [kind, setKind] = useState<ApprovalPolicyKind>('agent_post');
  // '' is no choice yet; 'workspace' is the whole workspace.
  const [where, setWhere] = useState<Id | '' | 'workspace'>('');
  const [approverId, setApproverId] = useState<Id | ''>('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<ApprovalPolicy | null>(null);
  const scope = POLICY_KINDS[kind];
  const ofKind = (r.data ?? []).filter((p) => p.kind === kind);
  const gated = new Set(ofKind.map((p) => p.channelId).filter((id): id is Id => id != null));
  const workspaceTaken = ofKind.some((p) => p.channelId == null && p.conversationId == null);
  const pickable = useMemo(() => (scope.place ? Object.values(channels).filter((c) => !c.archived && !gated.has(c.id)).sort((a, b) => a.name.localeCompare(b.name)) : []),
    [channels, r.data, kind]);
  const people = useMemo(() => Object.values(users).filter((u) => !u.removed && !u.pending && u.kind !== 'agent' && !u.bot && u.role !== 'GUEST')
    .sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const name = (id: Id) => users[id]?.name;
  const groupName = (id: Id) => groups.find((g) => g.id === id)?.name;
  const channelLabel = (id: Id) => '#' + (channels[id]?.name ?? t('admin.approvalPolicies.aChannel'));
  const place = (p: Pick<ApprovalPolicy, 'channelId' | 'conversationId'>) =>
    (p.channelId != null ? channelLabel(p.channelId) : p.conversationId != null ? t('admin.approvalPolicies.aConversation') : t('admin.approvalPolicies.theWholeWorkspace'));
  const pickKind = (next: ApprovalPolicyKind) => {
    setKind(next);
    setWhere(POLICY_KINDS[next].place ? '' : 'workspace');
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (where === '') return;
    setBusy(true);
    try {
      const p = await api.createApprovalPolicy(ws, {
        kind, ...(where === 'workspace' ? {} : { channelId: where }), approvers: approverId === '' ? { admins: true } : { users: [approverId] },
      });
      r.set((cur) => [...cur, p]);
      setWhere(scope.place ? '' : 'workspace');
      setApproverId('');
      toast({ message: policyAddedText(p, channelLabel) });
    } catch (err) {
      toast({ tone: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack-l">
      <Section
        title={t('admin.approvalPolicies.approvals')}
        description={t('admin.approvalPolicies.agentsAskBeforeThey')}
      >
        <ResourceView r={r}>
          {(list) => list.length ? (
            <ul className="rows">
              {list.map((p) => (
                <li key={p.id} className="item-row">
                  <div className="item-main">
                    <span className="item-title">{POLICY_KINDS[p.kind].label} · {place(p)}</span>
                    <span className="muted small">{t('admin.approvalPolicies.decidedBy', { approversText: approversText(p, name, groupName) })}</span>
                  </div>
                  <div className="item-actions">
                    <button type="button" className="btn btn-s" onClick={() => setRemoving(p)}>{t('admin.approvalPolicies.remove')}</button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title={t('admin.approvalPolicies.agentsActFreely')}>{t('admin.approvalPolicies.pickWhatAgentsShould')}</EmptyState>
          )}
        </ResourceView>
        <form className="inline-form" onSubmit={add} aria-label={t('admin.approvalPolicies.addAnApprovalPolicy')}>
          <label className="field"><span className="field-label">{t('admin.approvalPolicies.agentsAskBefore')}</span>
            <select className="input" value={kind} onChange={(e) => pickKind(e.target.value as ApprovalPolicyKind)}>
              {(Object.keys(POLICY_KINDS) as ApprovalPolicyKind[]).map((k) => <option key={k} value={k}>{POLICY_KINDS[k].label}</option>)}
            </select>
          </label>
          <label className="field"><span className="field-label">{t('admin.approvalPolicies.where')}</span>
            <select className="input" value={where} onChange={(e) => setWhere(e.target.value === 'workspace' ? 'workspace' : e.target.value ? Number(e.target.value) : '')} required>
              {scope.place && <option value="">{t('admin.approvalPolicies.chooseAChannel')}</option>}
              {scope.workspace && <option value="workspace" disabled={workspaceTaken}>{t('admin.approvalPolicies.theWholeWorkspace')}</option>}
              {pickable.map((c) => <option key={c.id} value={c.id}>#{c.name}</option>)}
            </select>
          </label>
          <label className="field"><span className="field-label">{t('admin.approvalPolicies.whoDecides')}</span>
            <select className="input" value={approverId} onChange={(e) => setApproverId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">{t('admin.approvalPolicies.anyAdmin')}</option>
              {people.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </label>
          <button type="submit" className="btn btn-primary" disabled={busy || where === '' || (where === 'workspace' && workspaceTaken)}><Icon name="plus" /><span>{busy ? t('admin.approvalPolicies.adding') : t('admin.approvalPolicies.add')}</span></button>
        </form>
      </Section>
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={removing ? policyRemoveTitle(removing, channelLabel) : ''}
        confirmLabel={t('admin.approvalPolicies.remove')}
        danger
        onConfirm={async () => {
          if (!removing) return;
          await api.deleteApprovalPolicy(removing.id);
          const id = removing.id;
          r.set((cur) => cur.filter((p) => p.id !== id));
        }}
      >
        <p>{t('admin.approvalPolicies.agentsWillGoAhead')}</p>
      </ConfirmDialog>
    </div>
  );
}
