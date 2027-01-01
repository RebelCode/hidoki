import { createHmac } from 'node:crypto';

// Deliveries from GitHub as its webhooks send them, cut to the fields that matter here and a few that
// don't. acme/web is an invented repository; its id is the one that lasts when it's renamed.

type Json = Record<string, any>;

export const person = (login: string, id = 5001) => ({ login, id, type: 'User', site_admin: false, html_url: `https://github.com/${login}` });
export const repository = (name = 'acme/web', id = 7001, updated_at: string | null = '2026-11-02T09:30:00Z') => ({
  id, node_id: 'R_kgDOAAAbWQ', name: name.split('/')[1], full_name: name, private: true, owner: person(name.split('/')[0]!, 4001),
  html_url: `https://github.com/${name}`, default_branch: 'main', updated_at, archived: false, visibility: 'private',
});

const common = (over: Json) => ({ repository: over.repository ?? repository(), organization: { login: 'acme', id: 4001 }, sender: over.sender === undefined ? person('ann') : over.sender });

export function pull(over: Json = {}): Json {
  const number = over.number ?? 12;
  return {
    id: 900_000 + number, number, state: 'open', locked: false, title: 'Fix the login page', user: person('ann'),
    body: 'The form was sent twice.\n\n- one click, one request', html_url: `https://github.com/acme/web/pull/${number}`,
    draft: false, merged: false, merged_by: null, merged_at: null, closed_at: null, commits: 1, additions: 4, deletions: 2, changed_files: 1,
    head: { label: 'acme:fix-login', ref: 'fix-login', sha: '3484a3fb816e0859fd6e1cea078d76385ff50625', repo: repository() },
    base: { label: 'acme:main', ref: 'main', sha: 'f95f852bd8fca8fcc58a9a2d6c842781e32a215e', repo: repository() },
    ...over,
  };
}
export const pullRequest = (action: string, over: Json = {}, rest: Json = {}): Json => {
  const pr = pull(over);
  return { action, number: pr.number, pull_request: pr, ...common(rest) };
};
export const review = (state: string, body: string | null, over: Json = {}, rest: Json = {}): Json => ({
  action: rest.action ?? 'submitted', pull_request: pull(over), ...common(rest),
  review: { id: 80_001, user: person('ben', 5002), body, state, commit_id: '3484a3fb816e0859fd6e1cea078d76385ff50625', submitted_at: '2026-12-01T10:00:00Z', author_association: 'MEMBER' },
});

export function issue(over: Json = {}): Json {
  const number = over.number ?? 31;
  return {
    id: 600_000 + number, number, title: 'Search is slow', user: person('cho', 5003), labels: [], state: 'open', state_reason: null, locked: false,
    comments: 0, body: 'It takes **ten** seconds.', html_url: `https://github.com/acme/web/issues/${number}`, created_at: '2026-12-01T09:00:00Z', ...over,
  };
}
export const issues = (action: string, over: Json = {}, rest: Json = {}): Json => ({ action, issue: issue(over), ...common(rest) });
export const issueComment = (body: string, over: Json = {}, rest: Json = {}): Json => ({
  action: rest.action ?? 'created', issue: issue(over), ...common(rest),
  comment: { id: 70_001, user: person('ben', 5002), body, html_url: 'https://github.com/acme/web/issues/31#issuecomment-70001', author_association: 'MEMBER' },
});
export const onPull = { number: 12, title: 'Fix the login page', user: person('ann'), body: 'The form was sent twice.', draft: false, pull_request: { url: 'https://api.github.com/repos/acme/web/pulls/12', merged_at: null } };

export const release = (action: string, over: Json = {}, rest: Json = {}): Json => ({
  action, ...common(rest),
  release: { id: 50_001, tag_name: 'v2.1.0', target_commitish: 'main', name: 'Winter release', draft: false, prerelease: false, author: person('ann'), body: '## New\n\n- Faster search', assets: [], ...over },
});

export function workflowRun(conclusion: string, over: Json = {}, rest: Json = {}): Json {
  const number = over.run_number ?? 163;
  const run = {
    id: 40_000 + number, name: 'CI', display_title: 'Speed up search', head_branch: 'main', head_sha: '3484a3fb816e0859fd6e1cea078d76385ff50625', path: '.github/workflows/ci.yml',
    run_number: number, run_attempt: 1, event: 'push', status: 'completed', conclusion, workflow_id: 30_001, pull_requests: [],
    actor: person('ann'), triggering_actor: person('ann'), repository: repository(), head_repository: repository(), ...over,
  };
  return { action: rest.action ?? 'completed', ...common(rest), workflow_run: run, workflow: { id: run.workflow_id, name: run.name, path: run.path, state: 'active' } };
}

export const ping = (rest: Json = {}): Json => ({
  zen: 'Keep it logically awesome.', hook_id: 20_001, ...common(rest),
  hook: { type: 'Repository', id: 20_001, name: 'web', active: true, events: ['pull_request', 'issues'], config: { content_type: 'json', insecure_ssl: '0' } },
});

export const sign = (secret: string, body: string | Uint8Array) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

let deliveries = 0;
export const deliveryId = () => `72d3162e-cc78-11e3-81ab-${String(++deliveries).padStart(12, '0')}`;

export const deliveryHeaders = (event: string, secret: string, body: string | Uint8Array, id = deliveryId()): Record<string, string> => ({
  'content-type': 'application/json', 'user-agent': 'GitHub-Hookshot/044aadd', 'x-github-event': event, 'x-github-delivery': id,
  'x-github-hook-id': '20001', 'x-github-hook-installation-target-type': 'repository', 'x-hub-signature-256': sign(secret, body),
});
