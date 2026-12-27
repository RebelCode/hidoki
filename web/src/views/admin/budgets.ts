import type { Budget, BudgetBreach, BudgetLimits, UsageLine } from '../../api/types.ts';
import { t as tr } from '../../i18n/index.ts';

// The budget form keeps strings so a blank field means "no limit".
export type BudgetForm = { dailyUnits: string; dailyPosts: string; monthlyUnits: string; monthlyPosts: string };

const str = (n: number | null | undefined) => (n == null ? '' : String(n));

export const formFromBudget = (b: Budget | null): BudgetForm => ({
  dailyUnits: str(b?.daily?.units), dailyPosts: str(b?.daily?.posts), monthlyUnits: str(b?.monthly?.units), monthlyPosts: str(b?.monthly?.posts),
});

// A whole number above zero, or null for blank; anything else is an error to show.
export function parseLimit(raw: string): number | null | 'invalid' {
  const t = raw.trim();
  if (!t) return null;
  return /^\d+$/.test(t) && Number(t) > 0 && Number(t) <= 1_000_000_000 ? Number(t) : 'invalid';
}

export function budgetFromForm(f: BudgetForm): Budget | 'invalid' {
  const v = [f.dailyUnits, f.dailyPosts, f.monthlyUnits, f.monthlyPosts].map(parseLimit);
  if (v.includes('invalid')) return 'invalid';
  const [du, dp, mu, mp] = v as (number | null)[];
  const limits = (units: number | null, posts: number | null): BudgetLimits | null => (units == null && posts == null ? null : { units, posts });
  return { daily: limits(du!, dp!), monthly: limits(mu!, mp!) };
}

const of = (used: number, max: number | null | undefined, unit: 'units' | 'posts') =>
  max == null ? tr(unit === 'units' ? 'admin.budgets.usedUnits' : 'admin.budgets.usedPosts', { count: used }) : tr(unit === 'units' ? 'admin.budgets.usedOfUnits' : 'admin.budgets.usedOfPosts', { used, count: max });

export function usageText(line: Pick<UsageLine, 'units' | 'posts' | 'limits'>): string {
  return `${of(line.units, line.limits?.units, 'units')}, ${of(line.posts, line.limits?.posts, 'posts')}`;
}

export function pausedLabel(b: BudgetBreach | null): string | null {
  if (!b) return null;
  const period = b.period === 'day' ? tr('admin.budgets.daily') : tr('admin.budgets.monthly');
  return b.subject === 'agent' ? tr('admin.budgets.pausedBudgetReached', { period }) : tr('admin.budgets.pausedWorkspaceBudgetReached', { period });
}
