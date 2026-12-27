import { z } from 'zod';
import type { Operation } from '../api/boundary.ts';
import { problem } from '../api/problems.ts';
import type { Credential } from '../auth/credentials.ts';
import { all, getSetting, now, one, run, setSetting, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';

// Agent budgets (API-SPEC 3.7). Hidoki measures what it can see: API cost units and posts. Each
// agent and each workspace (all its agents together) can have a daily and a monthly ceiling. A
// write is charged in its own transaction, so concurrent writes can't overshoot; a write that
// would cross a ceiling gets 429 budget-exhausted, and reads keep working.

const limit = () => z.number().int().positive().max(1_000_000_000).nullable().optional();
const limits = z.object({ units: limit(), posts: limit() });
export const budgetSchema = z.object({ daily: limits.nullable().optional(), monthly: limits.nullable().optional() }).meta({ id: 'Budget' });

export type Budget = z.output<typeof budgetSchema>;
export type Period = 'day' | 'month';
type Measure = 'units' | 'posts';
type Subject = { key: string; kind: 'agent' | 'workspace'; budget: Budget | null };
type Usage = { units: number; posts: number; warned: number };

const POST_OPERATIONS = new Set(['createThread', 'createComment', 'createMessage']);
const WARN_AT = 0.8;
const FIELD: Record<Period, 'daily' | 'monthly'> = { day: 'daily', month: 'monthly' };

export function parseBudget(raw: string | null | undefined): Budget | null {
  if (!raw) return null;
  try {
    const parsed = budgetSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// An empty budget is no budget: it stores as null.
export function storedBudget(b: Budget | null): string | null {
  const keep = (l: Budget['daily']) => (l && (l.units != null || l.posts != null) ? { units: l.units ?? null, posts: l.posts ?? null } : null);
  const daily = keep(b?.daily);
  const monthly = keep(b?.monthly);
  return daily || monthly ? JSON.stringify({ daily, monthly }) : null;
}

const workspaceKey = (workspaceId: number) => `workspace:${workspaceId}:agent_budget`;
export const workspaceBudget = (db: DB, workspaceId: number) => parseBudget(getSetting(db, workspaceKey(workspaceId)));
export const setWorkspaceBudget = (db: DB, workspaceId: number, b: Budget | null) => {
  const stored = storedBudget(b);
  if (stored) setSetting(db, workspaceKey(workspaceId), stored);
  else run(db, 'DELETE FROM settings WHERE key = ?', workspaceKey(workspaceId));
};

const pad = (n: number) => String(n).padStart(2, '0');

// UTC periods: the key a counter row uses and when the period ends.
export function periodOf(period: Period, at = now()) {
  const d = new Date(at * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (period === 'day') {
    return { key: `day:${y}-${pad(m + 1)}-${pad(d.getUTCDate())}`, resetsAt: Date.UTC(y, m, d.getUTCDate() + 1) / 1000 };
  }
  return { key: `month:${y}-${pad(m + 1)}`, resetsAt: Date.UTC(y, m + 1, 1) / 1000 };
}

const usageOf = (db: DB, subject: string, period: string): Usage =>
  one<Usage>(db, 'SELECT units, posts, warned FROM budget_usage WHERE subject = ? AND period = ?', subject, period) ?? { units: 0, posts: 0, warned: 0 };

type AgentInfo = { user_id: number; workspace_id: number; owner_id: number | null; budget: string | null };

const agentOf = (db: DB, userId: number) =>
  one<AgentInfo>(db, 'SELECT user_id, workspace_id, owner_id, budget FROM agents WHERE user_id = ?', userId);

const subjectsOf = (db: DB, a: AgentInfo): Subject[] => [
  { key: `agent:${a.user_id}`, kind: 'agent', budget: parseBudget(a.budget) },
  { key: `workspace:${a.workspace_id}`, kind: 'workspace', budget: workspaceBudget(db, a.workspace_id) },
];

export type Breach = { subject: 'agent' | 'workspace'; period: Period; measure: Measure; limit: number; used: number; resetsAt: number };

// The first ceiling this charge would cross, if any.
function breach(db: DB, a: AgentInfo, charge: Record<Measure, number>, at = now()): Breach | null {
  for (const s of subjectsOf(db, a)) {
    for (const period of ['day', 'month'] as const) {
      const ceiling = s.budget?.[FIELD[period]];
      if (!ceiling) continue;
      const p = periodOf(period, at);
      const used = usageOf(db, s.key, p.key);
      for (const measure of ['units', 'posts'] as const) {
        const max = ceiling[measure];
        if (max != null && charge[measure] > 0 && used[measure] + charge[measure] > max) {
          return { subject: s.kind, period, measure, limit: max, used: used[measure], resetsAt: p.resetsAt };
        }
      }
    }
  }
  return null;
}

function exhausted(b: Breach) {
  const who = b.subject === 'agent' ? "This agent's" : "The workspace's agent";
  const unit = (b.measure === 'units' ? 'cost unit' : 'post') + (b.limit === 1 ? '' : 's');
  const detail = `${who} ${b.period === 'day' ? 'daily' : 'monthly'} budget of ${b.limit} ${unit} is spent`;
  return problem('budget-exhausted', {
    detail,
    headers: { 'retry-after': String(Math.max(1, b.resetsAt - now())) },
    extra: { budget: b },
    legacy: { status: 429, code: 'budget_exhausted', message: detail },
  });
}

const chargeFor = (operation: Operation): Record<Measure, number> =>
  ({ units: operation.cost ?? 1, posts: operation.posts ?? (POST_OPERATIONS.has(operation.operationId) ? 1 : 0) });

const metered = (operation: Operation, credential: Credential | null) =>
  operation.mutating && !!credential && credential.kind !== 'session';

const admins = (db: DB, workspaceId: number) =>
  all<{ user_id: number }>(db, "SELECT user_id FROM workspace_users WHERE workspace_id = ? AND role = 'ADMIN' AND removed = 0", workspaceId).map((r) => r.user_id);

// Charges the write and sends agent.budget_warning once at 80% and once when a ceiling is reached.
function charge(deps: Pick<Deps, 'db' | 'events'>, a: AgentInfo, amount: Record<Measure, number>, at = now()) {
  const { db } = deps;
  for (const s of subjectsOf(db, a)) {
    for (const period of ['day', 'month'] as const) {
      const p = periodOf(period, at);
      run(db, `INSERT INTO budget_usage (subject, period, units, posts) VALUES (?, ?, ?, ?)
        ON CONFLICT (subject, period) DO UPDATE SET units = units + excluded.units, posts = posts + excluded.posts`, s.key, p.key, amount.units, amount.posts);
      const ceiling = s.budget?.[FIELD[period]];
      if (!ceiling) continue;
      const used = usageOf(db, s.key, p.key);
      const ratio = Math.max(...(['units', 'posts'] as const).map((m) => (ceiling[m] ? used[m] / ceiling[m]! : 0)));
      const level = ratio >= 1 ? 2 : ratio >= WARN_AT ? 1 : 0;
      if (level <= used.warned) continue;
      run(db, 'UPDATE budget_usage SET warned = ? WHERE subject = ? AND period = ?', level, s.key, p.key);
      const to = new Set<number>(s.kind === 'workspace' ? admins(db, a.workspace_id) : []);
      if (a.owner_id != null) to.add(a.owner_id);
      deps.events.toUsers(to, 'agent.budget_warning', a.workspace_id, {
        object: 'budget_warning', agentId: a.user_id, workspaceId: a.workspace_id, subject: s.kind, period,
        level: level === 2 ? 'reached' : 'warning', units: used.units, posts: used.posts, limits: ceiling, resetsAt: p.resetsAt,
      });
    }
  }
}

export function installBudgets(deps: Pick<Deps, 'db' | 'events' | 'boundary'>): void {
  const { db, boundary } = deps;
  boundary.addCheck(({ operation, credential }) => {
    if (!metered(operation, credential)) return undefined;
    const a = agentOf(db, credential.userId);
    const b = a && breach(db, a, chargeFor(operation));
    return b ? { outcome: 'deny', problem: exhausted(b) } : undefined;
  });
  // Checked again inside the write's transaction, where nothing else can charge in between.
  boundary.addCommitHook(({ operation, credential }) => {
    if (!metered(operation, credential)) return;
    const a = agentOf(db, credential!.userId);
    if (!a) return;
    const amount = chargeFor(operation);
    const b = breach(db, a, amount);
    if (b) throw exhausted(b);
    charge(deps, a, amount);
  });
}

export type UsageLine = { subject: 'agent' | 'workspace'; units: number; posts: number; limits: { units: number | null; posts: number | null } | null; resetsAt: number };

// What an agent and its workspace have spent this period, against their ceilings.
export function usageReport(db: DB, agentId: number, period: Period) {
  const a = agentOf(db, agentId)!;
  const p = periodOf(period);
  const lines: UsageLine[] = subjectsOf(db, a).map((s) => {
    const used = usageOf(db, s.key, p.key);
    const ceiling = s.budget?.[FIELD[period]];
    return { subject: s.kind, units: used.units, posts: used.posts, limits: ceiling ? { units: ceiling.units ?? null, posts: ceiling.posts ?? null } : null, resetsAt: p.resetsAt };
  });
  return { object: 'budget_usage' as const, agentId, period, budget: parseBudget(a.budget), agent: lines[0]!, workspace: lines[1]!, exhausted: breach(db, a, { units: 1, posts: 1 }) };
}

export function workspaceUsage(db: DB, workspaceId: number) {
  const budget = workspaceBudget(db, workspaceId);
  const line = (period: Period) => {
    const p = periodOf(period);
    const used = usageOf(db, `workspace:${workspaceId}`, p.key);
    return { units: used.units, posts: used.posts, resetsAt: p.resetsAt };
  };
  return { object: 'workspace_budget' as const, workspaceId, budget, usage: { day: line('day'), month: line('month') } };
}
