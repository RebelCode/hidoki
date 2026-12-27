import { useMemo, useState } from 'react';
import { buildUrl, request } from '../../api/client.ts';
import type { Id } from '../../api/types.ts';
import { errorMessage } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { userBadge } from '../../ui/AiBadge.tsx';
import { Icon } from '../../ui/Icon.tsx';
import { Section, useResource } from '../settings/common.tsx';
import { joinList, t } from '../../i18n/index.ts';
import { fullDate } from '../../lib/time.ts';

export type AuditEntry = {
  id: number;
  createdAt: number;
  operationId: string;
  status: string;
  requestId: string;
  ip: string | null;
  userAgent: string | null;
  actor: { userId: number | null; kind: string; credentialId: number | null; appId: number | null; runId: number | null };
  approvalId: number | null;
  target: { type: string; id: number | null } | null;
  changedFields: { field: string }[];
  detail?: { aiEnabled?: boolean; provider?: { host: string } | null } | null;
};

type Page = { data: AuditEntry[]; nextCursor: string | null };
export type AuditFilters = { actorId: string; actorKind: string; operationId: string; target: string; from: string; to: string };

const EMPTY: AuditFilters = { actorId: '', actorKind: '', operationId: '', target: '', from: '', to: '' };
const kinds = (): [string, string][] => [['', t('admin.audit.kindEveryone')], ['human', t('admin.audit.kindPeople')], ['agent', t('admin.audit.kindAgents')], ['integration', t('admin.audit.kindIntegrations')], ['system', t('admin.audit.kindSystem')]];

// "createChannelNote" reads as "Create channel note".
export function operationLabel(operationId: string): string {
  const words = operationId.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const dayStart = (date: string) => Math.floor(new Date(date + 'T00:00:00').getTime() / 1000);

// "thread 155" filters to one object, "thread" to every thread.
const parseTarget = (s: string) => /^\s*([a-z_]+)(?:\s+(\d+))?\s*$/i.exec(s);

export function auditQuery(f: AuditFilters): Record<string, string | number | undefined> {
  const target = parseTarget(f.target);
  return {
    actorId: f.actorId || undefined,
    actorKind: f.actorKind || undefined,
    operationId: f.operationId.trim() || undefined,
    targetType: target ? target[1]!.toLowerCase() : undefined,
    targetId: target?.[2] ? Number(target[2]) : undefined,
    createdAfter: f.from ? dayStart(f.from) : undefined,
    createdBefore: f.to ? dayStart(f.to) + 86400 : undefined,
  };
}

function download(href: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = 'audit-log.jsonl';
  a.click();
}

const when = (at: number) => fullDate(at);

// The one change whose value the log keeps: which way the AI switch went, and who AI requests go to.
export function aiChange(e: Pick<AuditEntry, 'operationId' | 'detail'>): string {
  if (e.operationId !== 'updateWorkspace' || typeof e.detail?.aiEnabled !== 'boolean') return '';
  if (!e.detail.aiEnabled) return t('admin.audit.aiOff');
  return e.detail.provider ? t('admin.audit.aiOnTo', { host: e.detail.provider.host }) : t('admin.audit.aiOn');
}

function via(e: AuditEntry): string {
  if (e.actor.appId) return t('admin.audit.viaApp');
  if (e.actor.credentialId) return e.actor.kind === 'agent' ? t('admin.audit.viaAgentKey') : t('admin.audit.viaApiToken');
  return e.actor.kind === 'system' ? t('admin.audit.viaServer') : t('admin.audit.viaSession');
}

export function AuditLog({ ws }: { ws: Id }) {
  const users = useStore((s) => s.users);
  const [filters, setFilters] = useState<AuditFilters>(EMPTY);
  const [more, setMore] = useState<Page | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  const query = useMemo(() => auditQuery(filters), [filters]);
  const path = `/workspaces/${ws}/audit`;
  const r = useResource(() => {
    setMore(null);
    setMoreError('');
    return request<Page>('GET', path, undefined, query);
  }, [path, query]);
  const people = useMemo(() => Object.values(users).filter((u) => !u.removed).sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const set = (k: keyof AuditFilters) => (e: { target: { value: string } }) => setFilters((f) => ({ ...f, [k]: e.target.value }));
  const entries = [...(r.data?.data ?? []), ...(more?.data ?? [])];
  const cursor = more ? more.nextCursor : r.data?.nextCursor ?? null;
  const loadMore = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    setMoreError('');
    try {
      const next = await request<Page>('GET', path, undefined, { ...query, cursor });
      setMore((cur) => ({ data: [...(cur?.data ?? []), ...next.data], nextCursor: next.nextCursor }));
    } catch (err) {
      setMoreError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };
  const name = (id: number | null) => (id == null ? t('admin.audit.theServer') : users[id]?.name ?? t('admin.audit.user', { id }));
  const filtered = Object.values(query).some((v) => v !== undefined);
  return (
    <Section title={t('admin.audit.auditLog')} description={t('admin.audit.everyChangeMadeThrough')}
      action={<button type="button" className="btn btn-s" onClick={() => download(buildUrl(`${path}/export`, query))}><Icon name="download" />{t('admin.audit.downloadJsonl')}</button>}>
      <div className="form-grid">
        <label className="field"><span className="field-label">{t('admin.audit.who')}</span>
          <select className="input" value={filters.actorId} onChange={set('actorId')}>
            <option value="">{t('admin.audit.anyone')}</option>
            {people.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">{t('admin.audit.kind')}</span>
          <select className="input" value={filters.actorKind} onChange={set('actorKind')}>
            {kinds().map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">{t('admin.audit.operation')}</span>
          <input className="input" value={filters.operationId} onChange={set('operationId')} placeholder={t('admin.audit.eGCreatecomment')} list="audit-operations" />
          <datalist id="audit-operations">{[...new Set(entries.map((e) => e.operationId))].map((op) => <option key={op} value={op} />)}</datalist>
        </label>
        <label className="field"><span className="field-label">{t('admin.audit.target')}</span>
          <input className="input" value={filters.target} onChange={set('target')} placeholder={t('admin.audit.eGThread155')} />
        </label>
        <label className="field"><span className="field-label">{t('admin.audit.from')}</span><input className="input" type="date" value={filters.from} onChange={set('from')} /></label>
        <label className="field"><span className="field-label">{t('admin.audit.to')}</span><input className="input" type="date" value={filters.to} onChange={set('to')} /></label>
      </div>
      {filtered && <div className="row"><button type="button" className="btn btn-s" onClick={() => setFilters(EMPTY)}>{t('admin.audit.clearFilters')}</button></div>}
      {r.status === 'error' && r.data !== undefined && <p className="field-error" role="alert">{r.error}</p>}
      {r.status === 'error' && r.data === undefined ? (
        <p className="field-error" role="alert">{r.error} <button type="button" className="btn btn-s" onClick={r.reload}>{t('admin.audit.retry')}</button></p>
      ) : r.data === undefined ? (
        <div className="skeleton-list" aria-busy="true" aria-label={t('admin.audit.loading')} />
      ) : entries.length === 0 ? (
        <p className="muted small">{filtered ? t('admin.audit.nothingMatchesTheseFilters') : t('admin.audit.noChangesRecordedYet')}</p>
      ) : (
        <ul className="rows">
          {entries.map((e) => (
            <li key={e.id} className="item-row">
              <Icon name={e.actor.kind === 'human' ? 'edit' : e.actor.kind === 'system' ? 'settings' : 'plug'} />
              <div className="item-main">
                <span className="item-title">
                  {name(e.actor.userId)}{e.actor.kind === 'agent' ? (e.actor.userId != null && userBadge(users[e.actor.userId]) === 'app' ? t('admin.audit.app') : t('admin.audit.ai')) : ''} · {operationLabel(e.operationId)}
                  {e.target ? ` · ${e.target.type}${e.target.id != null ? ' ' + e.target.id : ''}` : ''}
                  {e.status !== 'ok' ? ` · ${e.status}` : ''}
                </span>
                <span className="muted small truncate">
                  {t('admin.audit.via', { when: when(e.createdAt), via: via(e) })}
                  {e.changedFields.length ? t('admin.audit.changed', { join: joinList(e.changedFields.map((f) => f.field)) }) : ''}
                  {aiChange(e)}
                  {e.ip ? ` · ${e.ip}` : ''}
                </span>
              </div>
              <code className="muted small" title={t('admin.audit.requestId')}>{e.requestId}</code>
            </li>
          ))}
        </ul>
      )}
      {moreError && <p className="field-error" role="alert">{moreError}</p>}
      {cursor && <div className="row"><button type="button" className="btn" onClick={loadMore} disabled={loadingMore}>{loadingMore ? t('admin.audit.loading2') : t('admin.audit.loadMore')}</button></div>}
    </Section>
  );
}
