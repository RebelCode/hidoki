import type { Deps } from '../http.ts';
import { call, IntegrationError, seg } from './http.ts';

// The four GitHub calls Hidoki makes. A fine-grained personal access token (or any token GitHub
// accepts as Bearer) with Issues read and write on the repositories the team wants to file into.

export const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const isRepoName = (s: string) => REPO.test(s) && !s.split('/')[1]!.startsWith('.');

export type Repo = { fullName: string; private: boolean };
export type Issue = { repo: string; number: number; url: string; title: string; state: 'open' | 'closed'; stateReason: string | null };

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export async function githubAccount(deps: Deps, token: string): Promise<string> {
  const me = await call(deps, { provider: 'github', method: 'GET', path: '/user', token });
  const login = str(me?.login);
  if (!login) throw new IntegrationError('invalid', "GitHub didn't say whose token this is");
  return login;
}

// Repositories the token can file issues in, newest activity first. Read once per few minutes per
// workspace; the create route checks the chosen repo against this list.
export async function githubRepos(deps: Deps, token: string): Promise<Repo[]> {
  const out: Repo[] = [];
  for (let page = 1; page <= 3; page++) {
    const list = await call<unknown[]>(deps, { provider: 'github', method: 'GET', path: '/user/repos', token, query: { per_page: '100', sort: 'pushed', page: String(page) } });
    if (!Array.isArray(list)) break;
    for (const r of list as any[]) {
      const fullName = str(r?.full_name);
      if (!isRepoName(fullName) || r?.archived || r?.has_issues === false) continue;
      out.push({ fullName, private: !!r?.private });
    }
    if (list.length < 100) break;
  }
  return out;
}

function issueOf(repo: string, b: any): Issue {
  const number = Number(b?.number);
  const url = str(b?.html_url);
  if (!Number.isInteger(number) || number <= 0 || !url.startsWith('https://github.com/')) throw new IntegrationError('failed', 'GitHub sent an issue Hidoki could not read');
  return { repo, number, url, title: str(b?.title), state: b?.state === 'closed' ? 'closed' : 'open', stateReason: str(b?.state_reason) || null };
}

export async function createGithubIssue(deps: Deps, token: string, repo: string, title: string, body: string): Promise<Issue> {
  const [owner, name] = repo.split('/') as [string, string];
  return issueOf(repo, await call(deps, { provider: 'github', method: 'POST', path: `/repos/${seg(owner)}/${seg(name)}/issues`, token, body: { title, body } }));
}

export async function getGithubIssue(deps: Deps, token: string, repo: string, number: number): Promise<Issue> {
  const [owner, name] = repo.split('/') as [string, string];
  return issueOf(repo, await call(deps, { provider: 'github', method: 'GET', path: `/repos/${seg(owner)}/${seg(name)}/issues/${seg(number)}`, token }));
}
