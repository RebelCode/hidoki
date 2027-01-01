import MarkdownIt from 'markdown-it';
import { escapeStart, withoutMentions } from '../services/slack-format.ts';
import { htmlToMarkdown, oneLine, quote, typed } from './wporg-text.ts';

// What a GitHub webhook delivery says, as posts. Anyone on GitHub may have written the text in it, so
// names, titles and branches are escaped, bodies go through htmlToMarkdown, and links to GitHub are
// put together here rather than taken from the payload.

export const EVENT_GROUPS = ['pull_requests', 'reviews', 'issues', 'comments', 'releases', 'builds'] as const;
export type EventGroup = (typeof EVENT_GROUPS)[number];

export type Activity = {
  group: EventGroup;
  item: string;
  // The issue's or pull request's.
  number?: number;
  title: string;
  opening: string;
  // The comment it adds to a thread that's already there, or null when that needs none.
  update: string | null;
  // What it posts when there's no thread yet.
  first: 'opening' | 'opening and update' | 'nothing';
  // For a build: rises with every run and every attempt at one.
  run?: number;
  passed?: boolean;
};

type Json = Record<string, unknown>;

const TITLE_MAX = 200;
const NAME_MAX = 100;
const BODY_READ = 10_000;

const obj = (v: unknown): Json => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const id = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null);

const REPO_NAME = /^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/;

// owner/name from what someone typed: that, or an address in the repository.
export function repoFrom(input: string): string | null {
  const text = input.trim();
  const path = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+\/[^/?#]+)/i.exec(text)?.[1] ?? text;
  const name = path.replace(/\.git$/i, '');
  return REPO_NAME.test(name) ? name : null;
}

// updatedAt is null when GitHub leaves it out.
export type Repository = { id: number; name: string; defaultBranch: string; updatedAt: number | null };

export function repositoryOf(payload: unknown): Repository | null {
  const repo = obj(obj(payload).repository);
  const repoId = id(repo.id);
  const name = str(repo.full_name);
  const updatedAt = Math.floor(Date.parse(str(repo.updated_at)) / 1000) || null;
  return repoId && REPO_NAME.test(name) ? { id: repoId, name, defaultBranch: str(repo.default_branch), updatedAt } : null;
}

const name = (v: unknown, max = NAME_MAX) => typed(oneLine(str(v), max));
const login = (v: unknown) => name(obj(v).login) || 'Someone';
const view = (url: string) => `[View on GitHub](${url})`;
const post = (...parts: string[]) => withoutMentions(parts.filter(Boolean).join('\n\n'));

const github = new MarkdownIt({ html: true, linkify: true, breaks: true });
github.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

export function quoted(body: unknown, publicUrl: string): string {
  const text = htmlToMarkdown(github.render(str(body).slice(0, BODY_READ)), publicUrl);
  return text && quote(text);
}

const CLOSED_AS: Record<string, string> = { completed: ' as completed', not_planned: ' as not planned', duplicate: ' as a duplicate' };

const FAILED: Record<string, string> = { failure: 'failed', timed_out: 'timed out', startup_failure: 'failed to start' };

// Null for what isn't posted, which is most of what GitHub can send.
export function readActivity(event: string, sent: unknown, publicUrl: string): Activity | null {
  const payload = obj(sent);
  const repo = repositoryOf(payload);
  if (!repo) return null;
  const action = str(payload.action);
  const home = `https://github.com/${repo.name}`;
  const who = login(payload.sender);

  // An issue, or a pull request, which GitHub also describes as an issue when someone comments on it.
  const numbered = (group: EventGroup, about: Json, pull: boolean, update: string | null): Activity | null => {
    const number = id(about.number);
    if (!number) return null;
    const head = obj(about.head);
    const from = name(obj(head.repo).id === repo.id ? head.ref : head.label);
    const into = name(obj(about.base).ref);
    const what = pull ? (about.draft === true ? 'Draft pull request' : 'Pull request') : 'Issue';
    return {
      group, number, item: `#${number}`, update,
      title: `${oneLine(str(about.title), TITLE_MAX - 20) || 'Untitled'} (#${number})`,
      opening: post(
        `${what} #${number} in ${typed(repo.name)}${from && into ? `, from ${from} into ${into}` : ''}`,
        quoted(about.body, publicUrl),
        `By ${login(about.user)} · ${view(`${home}/${pull ? 'pull' : 'issues'}/${number}`)}`,
      ),
      first: update === null ? 'opening' : 'opening and update',
    };
  };

  switch (event) {
    case 'pull_request': {
      const pr = obj(payload.pull_request);
      const merged = pr.merged === true;
      const said: Record<string, string | null> = {
        opened: null,
        ready_for_review: `${who} marked this as ready for review`,
        converted_to_draft: `${who} turned this back into a draft`,
        closed: merged ? `${pr.merged_by ? login(pr.merged_by) : who} merged this` : `${who} closed this without merging it`,
        reopened: `${who} reopened this`,
      };
      return Object.hasOwn(said, action) ? numbered('pull_requests', pr, true, said[action]!) : null;
    }
    case 'pull_request_review': {
      if (action !== 'submitted') return null;
      const review = obj(payload.review);
      const pr = obj(payload.pull_request);
      const state = str(review.state).toLowerCase();
      const body = quoted(review.body, publicUrl);
      const did = state === 'approved' ? 'approved this' : state === 'changes_requested' ? 'requested changes' : state === 'commented' && body ? 'reviewed this' : null;
      const reviewId = id(review.id);
      if (!did || !reviewId) return null;
      return numbered('reviews', pr, true, post(`${login(review.user)} ${did}`, body, view(`${home}/pull/${id(pr.number)}#pullrequestreview-${reviewId}`)));
    }
    case 'issues': {
      const issue = obj(payload.issue);
      const reason = str(issue.state_reason);
      const said: Record<string, string | null> = {
        opened: null,
        closed: `${who} closed this${Object.hasOwn(CLOSED_AS, reason) ? CLOSED_AS[reason] : ''}`,
        reopened: `${who} reopened this`,
      };
      return Object.hasOwn(said, action) ? numbered('issues', issue, false, said[action]!) : null;
    }
    case 'issue_comment': {
      const comment = obj(payload.comment);
      const issue = obj(payload.issue);
      const commentId = id(comment.id);
      if (action !== 'created' || !commentId) return null;
      const pull = !!issue.pull_request;
      return numbered('comments', issue, pull, post(`${login(comment.user)} commented`, quoted(comment.body, publicUrl),
        view(`${home}/${pull ? 'pull' : 'issues'}/${id(issue.number)}#issuecomment-${commentId}`)));
    }
    case 'release': {
      const release = obj(payload.release);
      const releaseId = id(release.id);
      const tag = oneLine(str(release.tag_name), TITLE_MAX);
      if (action !== 'published' || !releaseId || !tag) return null;
      return {
        group: 'releases', item: `release:${releaseId}`, update: null, first: 'opening',
        title: `Release: ${oneLine(str(release.name), TITLE_MAX - 20) || tag}`,
        opening: post(
          `${release.prerelease === true ? 'Pre-release' : 'Release'} ${typed(tag)} of ${typed(repo.name)}`,
          quoted(release.body, publicUrl),
          `By ${login(release.author)} · ${view(`${home}/releases/tag/${encodeURIComponent(tag).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))}`)}`,
        ),
      };
    }
    case 'workflow_run': {
      const run = obj(payload.workflow_run);
      const branch = str(run.head_branch);
      const conclusion = str(run.conclusion);
      const passed = conclusion === 'success';
      const [runId, workflowId, runNumber] = [id(run.id), id(run.workflow_id), id(run.run_number)];
      if (action !== 'completed' || !runId || !workflowId || !runNumber || (!passed && !Object.hasOwn(FAILED, conclusion))) return null;
      // A pull request's run carries the name of its own branch, which in a fork can be the default one's.
      if (!branch || branch !== repo.defaultBranch || obj(run.head_repository).id !== repo.id || str(run.event).startsWith('pull_request')) return null;
      const workflow = oneLine(str(run.name) || str(obj(payload.workflow).name), NAME_MAX) || 'A workflow';
      const how = FAILED[conclusion] ?? '';
      const link = `[run ${runNumber}](${home}/actions/runs/${runId})`;
      const about = escapeStart(name(run.display_title, TITLE_MAX));
      return {
        group: 'builds', item: `build:${workflowId}:${branch}`, passed,
        run: runNumber * 1000 + Math.min(id(run.run_attempt) ?? 1, 999),
        title: `${workflow} ${how} on ${oneLine(branch, NAME_MAX)}`,
        opening: post(
          escapeStart(`${typed(workflow)} ${how} on ${name(branch)} in ${typed(repo.name)}: ${link}`),
          about && quote(about),
          `Commit ${name(str(run.head_sha).slice(0, 7))} · Started by ${login(run.triggering_actor ?? run.actor)}`,
        ),
        update: passed ? `Passing again: ${link}` : `${how.charAt(0).toUpperCase()}${how.slice(1)} again: ${link}`,
        first: passed ? 'nothing' : 'opening',
      };
    }
    default:
      return null;
  }
}
