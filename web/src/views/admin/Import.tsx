import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client.ts';
import type { Id, ImportCount, ImportJob } from '../../api/types.ts';
import { readOnlyMessage } from '../../lib/billing.ts';
import { errorMessage, reloadWorkspace } from '../../store/actions.ts';
import { useReadOnly } from '../../store/billing.ts';
import { Section } from '../settings/common.tsx';
import { StationLine } from '../../ui/StationLine.tsx';
import { t, formatNumber } from '../../i18n/index.ts';

const STEP_LABEL: Record<string, string> = {
  get workspace() { return t('admin.import.step.workspace'); },
  get users() { return t('admin.import.step.users'); },
  get groups() { return t('admin.import.step.groups'); },
  get channels() { return t('admin.import.step.channels'); },
  get threads() { return t('admin.import.step.threads'); },
  get comments() { return t('admin.import.step.comments'); },
  get conversations() { return t('admin.import.step.conversations'); },
  get messages() { return t('admin.import.step.messages'); },
  get inbox() { return t('admin.import.step.inbox'); },
  get files() { return t('admin.import.step.files'); },
  get attachments() { return t('admin.import.step.attachments'); },
  get search() { return t('admin.import.step.search'); },
};

const countLabels = (): [string, string][] => [
  ['users', t('admin.import.count.users')],
  ['groups', t('admin.import.count.groups')],
  ['channels', t('admin.import.count.channels')],
  ['threads', t('admin.import.count.threads')],
  ['comments', t('admin.import.count.comments')],
  ['conversations', t('admin.import.count.conversations')],
  ['messages', t('admin.import.count.messages')],
];

const applied = (c: ImportCount) => (typeof c === 'number' ? c : c.applied);

export function importCounts(job: ImportJob): { label: string; value: number }[] {
  const p = job.progress ?? {};
  const rows = countLabels().filter(([k]) => p.counts?.[k] !== undefined).map(([k, label]) => ({ label, value: applied(p.counts![k]) }));
  const local = p.attachments?.local ?? (typeof p.counts?.attachmentsLocal === 'number' ? p.counts.attachmentsLocal : undefined);
  const remote = p.attachments?.remote ?? (typeof p.counts?.attachmentsRemote === 'number' ? p.counts.attachmentsRemote : undefined);
  if (local !== undefined) rows.push({ label: t('admin.import.attachmentsCopied'), value: local });
  if (remote) rows.push({ label: t('admin.import.attachmentsLeftAsLinks'), value: remote });
  return rows;
}

export function dmSummary(job: ImportJob): string {
  const c = job.progress?.counts ?? {};
  const n = (k: string) => (c[k] === undefined ? 0 : applied(c[k]));
  const conv = n('conversations');
  const msgs = n('messages');
  return t('admin.import.imported', { conversations: t('admin.import.conversations', { count: conv }), messages: t('admin.import.messages', { count: msgs }) });
}

// What an earlier import brought over that Twist's lists no longer have.
export function notListedTexts(job: ImportJob): string[] {
  const { threads = 0, conversations = 0 } = job.progress?.notListed ?? {};
  return [
    ...(threads ? [t('admin.import.threadsNotListed', { count: threads })] : []),
    ...(conversations ? [t('admin.import.conversationsNotListed', { count: conversations })] : []),
  ];
}

export function importStatusText(job: ImportJob): string {
  const p = job.progress ?? {};
  if (job.status === 'queued') return t('admin.import.waitingToStart');
  if (job.status === 'failed') return t('admin.import.theImportStopped');
  if (job.status === 'done') return t('admin.import.importFinished');
  if (job.status === 'incomplete') return t('admin.import.importFinishedButSome');
  const what = p.step ? STEP_LABEL[p.step] ?? p.step : '';
  const count = p.total ? t('admin.import.progress', { done: formatNumber(p.done ?? 0), total: formatNumber(p.total) }) : '';
  if (p.phase === 'load') return t('admin.import.step2Of2', { value: what || t('admin.import.everything'), count });
  if (p.scope === 'conversations' && p.step !== 'threads' && p.step !== 'comments') return t('admin.import.step1Of2', { value: p.total ? t('admin.import.progressConversations', { done: formatNumber(p.done ?? 0), total: formatNumber(p.total) }) : '' });
  return t('admin.import.step1Of22', { value: what || t('admin.import.yourWorkspace'), count });
}

type Station = 'people' | 'channels' | 'messages' | 'files' | 'finishing';

// The warm line groups the importer's steps into stations, in the order each pass runs them.
// Reading from Twist goes people, channels, messages, files; adding to the workspace copies files first
// and ends by building the search index.
const EXPORT_STATIONS: Station[] = ['people', 'channels', 'messages', 'files'];
const LOAD_STATIONS: Station[] = ['files', 'people', 'channels', 'messages', 'finishing'];
const STATION_OF: Record<string, Station> = {
  workspace: 'people', users: 'people', groups: 'people',
  channels: 'channels', hiddenChannels: 'channels', inbox: 'channels', threads: 'channels', comments: 'channels',
  conversations: 'messages', messages: 'messages',
  files: 'files', attachments: 'files',
  search: 'finishing',
};

const stationName = (s: Station): string => ({
  people: t('admin.import.station.people'),
  channels: t('admin.import.station.channels'),
  messages: t('admin.import.station.messages'),
  files: t('admin.import.station.files'),
  finishing: t('admin.import.station.finishing'),
})[s];

// The stations for a running workspace import and where it is now. Null when there is nothing to show:
// a messages-only import is a single step, and a job that hasn't reported a step yet has no place on the line.
export function importStations(job: ImportJob): { stations: string[]; current: number } | null {
  const p = job.progress ?? {};
  if (job.status !== 'running' || p.scope === 'conversations' || !p.step) return null;
  const line = p.phase === 'load' ? LOAD_STATIONS : EXPORT_STATIONS;
  const at = STATION_OF[p.step];
  const current = at ? line.indexOf(at) : -1;
  if (current < 0) return null;
  return { stations: line.map(stationName), current };
}

export function JobView({ ws, jobId, onRestart }: { ws: Id; jobId: Id; onRestart: () => void }) {
  const [job, setJob] = useState<ImportJob | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const j = await api.importJob(jobId);
        if (!live) return;
        setJob(j);
        setError('');
        if (j.status === 'done' || j.status === 'incomplete') void reloadWorkspace(ws);
        if (j.status === 'queued' || j.status === 'running') timer = setTimeout(tick, 1000);
      } catch (e) {
        if (!live) return;
        setError(errorMessage(e));
        timer = setTimeout(tick, 4000);
      }
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [jobId, ws]);

  if (!job) return error ? <p className="field-error" role="alert">{error}</p> : <p className="muted">{t('admin.import.checkingTheImport')}</p>;
  const p = job.progress ?? {};
  const running = job.status === 'queued' || job.status === 'running';
  const stations = importStations(job);
  const fraction = p.total ? Math.min(1, (p.done ?? 0) / p.total) : undefined;
  return (
    <div className="import-job" aria-live="polite">
      <p className={'import-status' + (job.status === 'failed' ? ' is-error' : job.status === 'done' ? ' is-done' : '')}>{importStatusText(job)}</p>
      {stations && <StationLine label={t('admin.import.stations')} stations={stations.stations} current={stations.current} />}
      {running && <progress className="progress" max={1} value={fraction} aria-label={t('admin.import.importProgress')} />}
      {error && <p className="field-hint">{t('admin.import.lostTouchWithThe', { error })}</p>}
      {job.status === 'failed' && (
        <>
          <p className="field-error">{job.error ?? t('admin.import.unknownError')}</p>
          <p className="muted small">{t('admin.import.runningItAgainIs')}</p>
          <div className="row"><button type="button" className="btn btn-primary" onClick={onRestart}>{t('admin.import.tryAgain')}</button></div>
        </>
      )}
      {(job.status === 'done' || job.status === 'incomplete') && (
        <>
          {job.status === 'incomplete' && job.error && <p className="field-error">{job.error}</p>}
          {p.scope === 'conversations' && <p>{dmSummary(job)}</p>}
          {notListedTexts(job).map((text) => <p key={text} className="muted">{text}</p>)}
          <dl className="counts">
            {importCounts(job).map((c) => (
              <div key={c.label}><dt>{c.label}</dt><dd>{formatNumber(c.value)}</dd></div>
            ))}
          </dl>
          {importCounts(job).some((c) => c.label === 'Attachments left as links') && p.scope !== 'conversations' && <p className="muted small">{t('admin.import.someAttachmentsStillPoint')}</p>}
          <div className="row"><button type="button" className={'btn' + (job.status === 'incomplete' ? ' btn-primary' : '')} onClick={onRestart}>{job.status === 'incomplete' ? t('admin.import.runItAgain') : t('admin.import.runAnotherImport')}</button></div>
        </>
      )}
      {running && <p className="muted small">{t('admin.import.youCanLeaveThis')}</p>}
    </div>
  );
}

export function ImportFromTwist({ ws }: { ws: Id }) {
  const readOnly = useReadOnly();
  const [params, setParams] = useSearchParams();
  const jobId = Number(params.get('job')) || null;
  const [token, setToken] = useState('');
  const [cookie, setCookie] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const job = await api.startTwistImport(ws, { token: token.trim(), cookie: cookie.trim() || undefined });
      setToken('');
      setCookie('');
      setParams({ job: String(job.id) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={t('admin.import.importFromTwist')} description={t('admin.import.copiesChannelsThreadsComments')}>
      {jobId ? (
        <JobView ws={ws} jobId={jobId} onRestart={() => setParams({})} />
      ) : (
        <form className="stack form-narrow" onSubmit={start} autoComplete="off">
          <label className="field">
            <span className="field-label">{t('admin.import.twistApiToken')}</span>
            <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} required autoComplete="off" spellCheck={false} />
            <span className="field-hint">{t('admin.import.aTokenWithAccess')}</span>
          </label>
          <label className="field">
            <span className="field-label">{t('admin.import.sessionCookieOptional')}</span>
            <input className="input mono" type="password" value={cookie} onChange={(e) => setCookie(e.target.value)} autoComplete="off" spellCheck={false} />
            <span className="field-hint">{t('admin.import.neededToCopyAttachments')}</span>
          </label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || readOnly || !token.trim()} title={readOnly ? readOnlyMessage() : undefined}>{busy ? t('admin.import.starting') : t('admin.import.startImport')}</button></div>
          <p className="muted small">{t('admin.import.theTokenAndCookie')}</p>
          <p className="muted small">{t('admin.import.othersPrivateChannels')}</p>
        </form>
      )}
    </Section>
  );
}
