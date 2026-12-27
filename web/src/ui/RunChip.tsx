import { useEffect, useState, useSyncExternalStore } from 'react';
import { request } from '../api/client.ts';
import type { Id, Run } from '../api/types.ts';
import { useStore } from '../store/store.ts';
import { t as tr } from '../i18n/index.ts';
import { AuthorBadge, userBadge } from './AiBadge.tsx';

// The run chip under a post an agent was asked about (API-SPEC 3.12): "{Agent} is working:
// {statusText}", the plan behind a toggle, and Stop. Runs load per thread or conversation and
// stay current through the run.* events the socket delivers.

const ACTIVE = new Set(['pending', 'working', 'awaiting_input']);
// The UI says the agent isn't responding when nobody claims a run within 10 seconds.
const CLAIM_GRACE_SEC = 10;

export const isActiveRun = (r: Pick<Run, 'status'>) => ACTIVE.has(r.status);

export function runChipText(run: Run, agentName: string, nowSec: number): string {
  if (run.cancelRequested) return tr('ui.runChip.stopping', { agentName });
  if (run.status === 'pending') return run.claimedAt == null && nowSec - run.createdAt > CLAIM_GRACE_SEC ? tr('ui.runChip.notResponding', { agentName }) : tr('ui.runChip.waitingFor', { agentName });
  if (run.status === 'awaiting_input') return tr('ui.runChip.waitingForReply', { agentName });
  return run.statusText ? tr('ui.runChip.workingOn', { agentName, status: run.statusText }) : tr('ui.runChip.working', { agentName });
}

export const canStop = (run: Run) => isActiveRun(run) && !run.cancelRequested;

type RunEvent = { type: string; data: unknown };

export function applyRunEvent(runs: Run[], ev: RunEvent): Run[] {
  if (!ev.type.startsWith('run.')) return runs;
  const run = ev.data as Run;
  if (!run || typeof run.id !== 'number') return runs;
  const rest = runs.filter((r) => r.id !== run.id);
  if (!isActiveRun(run)) return rest;
  return [...rest, run].sort((a, b) => a.id - b.id);
}

export const stopRun = (id: Id) => request<Run>('POST', `/runs/${id}/cancel`, {});

type Place = { threadId: Id; conversationId?: undefined } | { conversationId: Id; threadId?: undefined };
const keyOf = (p: { threadId?: Id | null; conversationId?: Id | null }) =>
  p.threadId != null ? 't' + p.threadId : p.conversationId != null ? 'v' + p.conversationId : null;

const byPlace = new Map<string, Run[]>();
const loading = new Set<string>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function put(key: string, runs: Run[]) {
  byPlace.set(key, runs);
  emit();
}

// Called with every realtime event; places nobody has opened yet are fetched when they are.
export function handleRunEvent(ev: RunEvent): void {
  if (!ev.type.startsWith('run.')) return;
  const run = ev.data as Run;
  const key = run ? keyOf(run) : null;
  const current = key ? byPlace.get(key) : undefined;
  if (key && current) put(key, applyRunEvent(current, ev));
}

function load(place: Place, key: string) {
  if (loading.has(key)) return;
  loading.add(key);
  const path = place.threadId != null ? `/threads/${place.threadId}/runs` : `/conversations/${place.conversationId}/runs`;
  request<{ data: Run[] }>('GET', path)
    .then((res) => put(key, (res.data ?? []).filter(isActiveRun)))
    .catch(() => put(key, byPlace.get(key) ?? []))
    .finally(() => loading.delete(key));
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function usePlaceRuns(place: Place): Run[] {
  const key = keyOf(place)!;
  const runs = useSyncExternalStore(subscribe, () => byPlace.get(key));
  useEffect(() => {
    if (!byPlace.has(key)) load(place, key);
  }, [key]);
  return runs ?? [];
}

function useNowSec(active: boolean): number {
  const [t, setT] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setT(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, [active]);
  return t;
}

export function RunChip({ run }: { run: Run }) {
  const agent = useStore((s) => s.users[run.agentId]);
  const name = agent?.name ?? tr('ui.runChip.theAgent');
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const nowSec = useNowSec(run.status === 'pending');
  const steps = run.plan ?? [];
  const stop = async () => {
    setStopping(true);
    try {
      const updated = await stopRun(run.id);
      handleRunEvent({ type: 'run.updated', data: updated });
    } finally {
      setStopping(false);
    }
  };
  return (
    <div className="run-chip" role="status">
      <div className="run-chip-row">
        <AuthorBadge kind={userBadge(agent) ?? 'ai'} />
        <span className="run-chip-text">{runChipText(run, name, nowSec)}</span>
        {steps.length > 0 && (
          <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? tr('ui.runChip.hidePlan') : tr('ui.runChip.showPlan')}
          </button>
        )}
        {canStop(run) && (
          <button type="button" className="btn btn-s run-chip-stop" onClick={() => void stop()} disabled={stopping}>{tr('ui.runChip.stop')}</button>
        )}
      </div>
      {open && steps.length > 0 && (
        <ol className="run-chip-plan">
          {steps.map((s, i) => (
            <li key={i} data-status={s.status}>{s.title}</li>
          ))}
        </ol>
      )}
    </div>
  );
}

// The chips for the runs a post started: under the thread's opening post, a comment or a message.
export function RunChips({ place, source }: { place: Place; source: { type: 'thread' | 'comment' | 'message'; id: Id } }) {
  const runs = usePlaceRuns(place).filter((r) => r.source?.type === source.type && r.source.id === source.id);
  if (!runs.length) return null;
  return (
    <div className="run-chips">
      {runs.map((r) => <RunChip key={r.id} run={r} />)}
    </div>
  );
}
