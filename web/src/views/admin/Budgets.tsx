import { useState, type FormEvent } from 'react';
import { api } from '../../api/client.ts';
import type { Agent, Budget, Id } from '../../api/types.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { Dialog } from '../../ui/Dialog.tsx';
import { ResourceView, SaveStatus, Section, formatDate, useResource, useSaver } from '../settings/common.tsx';
import { budgetFromForm, formFromBudget, pausedLabel, usageText, type BudgetForm } from './budgets.ts';
import { t } from '../../i18n/index.ts';

function BudgetFields({ value, onChange, disabled }: { value: BudgetForm; onChange: (f: BudgetForm) => void; disabled?: boolean }) {
  const field = (key: keyof BudgetForm, label: string) => (
    <label className="field">
      <span className="field-label">{label}</span>
      <input className="input" inputMode="numeric" pattern="[0-9]*" placeholder={t('admin.budgets.noLimit')} value={value[key]} disabled={disabled}
        onChange={(e) => onChange({ ...value, [key]: e.target.value })} />
    </label>
  );
  return (
    <div className="budget-grid">
      <fieldset className="budget-period">
        <legend className="field-label">{t('admin.budgets.eachDay')}</legend>
        {field('dailyUnits', t('admin.budgets.costUnits'))}
        {field('dailyPosts', t('admin.budgets.posts'))}
      </fieldset>
      <fieldset className="budget-period">
        <legend className="field-label">{t('admin.budgets.eachMonth')}</legend>
        {field('monthlyUnits', t('admin.budgets.costUnits'))}
        {field('monthlyPosts', t('admin.budgets.posts'))}
      </fieldset>
    </div>
  );
}

// The ceiling for all the workspace's agents together. Everyone sees the spend; admins set it.
export function WorkspaceBudget({ ws, admin }: { ws: Id; admin: boolean }) {
  const r = useResource(() => api.workspaceBudget(ws), [ws]);
  const [form, setForm] = useState<BudgetForm | null>(null);
  const saver = useSaver(async (b: Budget) => {
    const next = await api.setWorkspaceBudget(ws, b);
    r.set(() => next);
    setForm(formFromBudget(next.budget));
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const b = budgetFromForm(form!);
    if (b === 'invalid') return toast({ tone: 'error', message: t('admin.budgets.limitsAreWholeNumbers') });
    void saver.run(b);
  };
  return (
    <Section title={t('admin.budgets.agentBudget')} description={t('admin.budgets.aCeilingOnWhat')}>
      <ResourceView r={r} skeleton={1}>
        {(wb) => {
          const f = form ?? formFromBudget(wb.budget);
          const line = (p: 'day' | 'month') => ({ ...wb.usage[p], limits: wb.budget?.[p === 'day' ? 'daily' : 'monthly'] ?? null });
          return (
            <form className="stack" onSubmit={submit}>
              <p className="small budget-usage">
                <span>{t('admin.budgets.today', { usageText: usageText(line('day')) })}</span>
                <span>{t('admin.budgets.thisMonth', { usageText: usageText(line('month')) })}</span>
              </p>
              {admin ? (
                <>
                  <BudgetFields value={f} onChange={setForm} />
                  <div className="row-end"><SaveStatus state={saver.state} error={saver.error} /><button type="submit" className="btn btn-primary" disabled={saver.state === 'saving' || !form}>{t('admin.budgets.saveBudget')}</button></div>
                </>
              ) : (
                <p className="muted small">{wb.budget ? t('admin.budgets.anAdminSetThis') : t('admin.budgets.noBudgetSet')}</p>
              )}
            </form>
          );
        }}
      </ResourceView>
    </Section>
  );
}

export function AgentBudgetBadge({ agent }: { agent: Agent }) {
  const r = useResource(() => api.agentUsage(agent.id), [agent.id]);
  const label = pausedLabel(r.data?.exhausted ?? null);
  return label ? <span className="badge badge-warning">{label}</span> : null;
}

export function AgentBudgetDialog({ agent, onClose }: { agent: Agent | null; onClose: () => void }) {
  return (
    <Dialog open={!!agent} onClose={onClose} title={agent ? t('admin.budgets.budgetFor', { name: agent.name }) : t('admin.budgets.budget')}>
      {agent && <AgentBudgetForm agent={agent} onClose={onClose} />}
    </Dialog>
  );
}

function AgentBudgetForm({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const day = useResource(() => api.agentUsage(agent.id, 'day'), [agent.id]);
  const month = useResource(() => api.agentUsage(agent.id, 'month'), [agent.id]);
  const [form, setForm] = useState<BudgetForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const b = budgetFromForm(form ?? formFromBudget(day.data?.budget ?? null));
    if (b === 'invalid') return setError(t('admin.budgets.limitsAreWholeNumbers'));
    setBusy(true);
    setError('');
    try {
      await api.updateAgent(agent.id, { budget: b });
      toast({ message: t('admin.budgets.savedTheBudgetFor', { name: agent.name }) });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResourceView r={day} skeleton={2}>
      {(d) => {
        const paused = pausedLabel(d.exhausted);
        return (
          <form className="stack" onSubmit={submit}>
            <p className="muted small">{t('admin.budgets.hidokiMeasuresTheApi')}</p>
            {paused && <p className="budget-paused" role="status">{paused}</p>}
            <p className="small budget-usage">
              <span>{t('admin.budgets.today', { usageText: usageText(d.agent) })}</span>
              <span className="muted">{t('admin.budgets.resets', { date: formatDate(d.agent.resetsAt) })}</span>
              {month.data && <span>{t('admin.budgets.thisMonth', { usageText: usageText(month.data.agent) })}</span>}
            </p>
            <BudgetFields value={form ?? formFromBudget(d.budget)} onChange={setForm} disabled={busy} />
            {error && <p className="field-error" role="alert">{error}</p>}
            <div className="row-end">
              <button type="button" className="btn" onClick={onClose}>{t('admin.budgets.cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('admin.budgets.saving') : t('admin.budgets.saveBudget')}</button>
            </div>
          </form>
        );
      }}
    </ResourceView>
  );
}
