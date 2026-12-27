import { assert, test } from 'vitest';
import { budgetFromForm, formFromBudget, parseLimit, pausedLabel, usageText } from './budgets.ts';

test('blank fields are no limit; bad numbers are refused; a budget round-trips through the form', () => {
  assert.equal(parseLimit(''), null);
  assert.equal(parseLimit(' 40 '), 40);
  for (const bad of ['0', '-3', '2.5', 'ten']) assert.equal(parseLimit(bad), 'invalid', bad);
  const budget = { daily: { units: 500, posts: null }, monthly: null };
  assert.deepEqual(budgetFromForm(formFromBudget(budget)), budget);
  assert.deepEqual(budgetFromForm(formFromBudget(null)), { daily: null, monthly: null });
  assert.equal(budgetFromForm({ dailyUnits: 'x', dailyPosts: '', monthlyUnits: '', monthlyPosts: '' }), 'invalid');
});

test('usage reads against its limits, and a spent budget says which one paused the agent', () => {
  assert.equal(usageText({ units: 12, posts: 3, limits: { units: 100, posts: null } }), '12 of 100 cost units, 3 posts');
  assert.equal(usageText({ units: 0, posts: 0, limits: null }), '0 cost units, 0 posts');
  assert.equal(usageText({ units: 1, posts: 1, limits: { units: null, posts: 1 } }), '1 cost unit, 1 of 1 post');
  assert.equal(pausedLabel(null), null);
  assert.equal(pausedLabel({ subject: 'agent', period: 'day', measure: 'posts', limit: 5, used: 5, resetsAt: 0 }), 'Paused: daily budget reached');
  assert.equal(pausedLabel({ subject: 'workspace', period: 'month', measure: 'units', limit: 5, used: 5, resetsAt: 0 }), 'Paused: workspace monthly budget reached');
});
