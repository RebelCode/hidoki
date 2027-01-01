import type { Credential } from '../auth/credentials.ts';
import { all, now, one, run, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';
import { canSeeThread } from '../permissions.ts';
import type { CommentRow } from '../routes/comments.ts';
import { getThread, type ThreadRow } from '../routes/threads.ts';
import { fitTranscript, transcriptHeader, transcriptPosts, type TranscriptPost } from '../routes/transcript.ts';
import { postThreadSystemMessage, type Actor } from '../services/system-messages.ts';
import { connectionRow, tokenFor } from './connections.ts';
import { draftIssue, draftNotes, type Drafted, type IssueDraft, type Notes } from './drafts.ts';
import { createGithubIssue, getGithubIssue, githubRepos, type Repo } from './github.ts';
import { IntegrationError } from './http.ts';
import { bullet, createNotionPage, heading, linkParagraph, paragraph, todo, type Block, type DestinationKind } from './notion.ts';

const REPOS_TTL_MS = 5 * 60_000;
const STATE_TTL_S = 60;
const REFRESH_PER_CALL = 10;
const TRANSCRIPT_CHARS = 60_000;

export const threadLink = (deps: Deps, t: Pick<ThreadRow, 'id' | 'workspace_id' | 'channel_id'>) =>
  new URL(`/w/${t.workspace_id}/ch/${t.channel_id}/t/${t.id}`, deps.config.publicUrl).toString();

// ---- GitHub ----

const repoCache = new WeakMap<Deps, Map<number, { at: number; repos: Repo[] }>>();

export function forgetRepos(deps: Deps, workspaceId: number): void {
  repoCache.get(deps)?.delete(workspaceId);
}

export async function reposFor(deps: Deps, workspaceId: number): Promise<Repo[]> {
  let byWs = repoCache.get(deps);
  if (!byWs) repoCache.set(deps, (byWs = new Map()));
  const hit = byWs.get(workspaceId);
  if (hit && Date.now() - hit.at < REPOS_TTL_MS) return hit.repos;
  const repos = await githubRepos(deps, tokenFor(deps, workspaceId, 'github'));
  byWs.set(workspaceId, { at: Date.now(), repos });
  return repos;
}

export type IssueLinkRow = {
  id: number; workspace_id: number; thread_id: number; comment_id: number | null; repo: string; number: number; url: string; title: string;
  state: 'open' | 'closed'; state_reason: string | null; checked_at: number; created_by: number | null; created_at: number;
};

export const issueLinkJson = (r: IssueLinkRow) => ({
  object: 'github_issue' as const, id: r.id, threadId: r.thread_id, commentId: r.comment_id, repo: r.repo, number: r.number, url: r.url,
  title: r.title, state: r.state, stateReason: r.state_reason, checkedAt: r.checked_at, createdBy: r.created_by, createdAt: r.created_at,
});

// The text an issue is drafted from: one comment, or the thread's opening post.
export function issueSource(db: DB, thread: ThreadRow, commentId: number | null): string {
  if (commentId === null) return `${thread.title}\n\n${thread.content}`.trim();
  const c = one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ? AND thread_id = ? AND deleted = 0', commentId, thread.id);
  if (!c || (!c.content && c.system_message)) throw new IntegrationError('not_found', "That comment isn't in this thread");
  return c.content;
}

// model: whether the butler's model may draft it, which only a person's own call may.
export function draftIssueFor(deps: Deps, thread: ThreadRow, commentId: number | null, userId: number, model: boolean): Promise<Drafted<IssueDraft>> {
  return draftIssue(deps, { workspaceId: thread.workspace_id, userId, model, threadTitle: thread.title, text: issueSource(deps.db, thread, commentId), link: threadLink(deps, thread) });
}

// Files the issue in a repository the workspace's token can reach (the person picked it), records
// the link and posts a reference in the thread.
// commit runs the writes; a route passes its ctx.mutate, so they're audited in one transaction.
export type Commit = <T>(fn: () => T) => T;
const direct: Commit = (fn) => fn();

type NewIssue = { thread: ThreadRow; commentId: number | null; repo: string; title: string; body: string; actor: Actor; commit?: Commit };

// GitHub's webhook can report an issue before its answer here says which thread the issue came from.
const filing = new WeakMap<Deps, Map<Promise<unknown>, number>>();
const MAX_FILING_WAIT_MS = 5000;

export async function issuesBeingFiled(deps: Deps, workspaceId: number): Promise<void> {
  const mine = [...(filing.get(deps) ?? [])].filter(([, ws]) => ws === workspaceId).map(([issue]) => issue);
  if (!mine.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled(mine), new Promise((resolve) => (timer = setTimeout(resolve, MAX_FILING_WAIT_MS)))]);
  clearTimeout(timer);
}

export async function createIssueFromThread(deps: Deps, o: NewIssue): Promise<IssueLinkRow> {
  let issues = filing.get(deps);
  if (!issues) filing.set(deps, (issues = new Map()));
  const issue = fileIssue(deps, o);
  issues.set(issue, o.thread.workspace_id);
  try {
    return await issue;
  } finally {
    issues.delete(issue);
  }
}

async function fileIssue(deps: Deps, o: NewIssue): Promise<IssueLinkRow> {
  const { db } = deps;
  const ws = o.thread.workspace_id;
  if (o.commentId !== null) issueSource(db, o.thread, o.commentId);
  const repos = await reposFor(deps, ws);
  const repo = repos.find((r) => r.fullName.toLowerCase() === o.repo.toLowerCase());
  if (!repo) throw new IntegrationError('invalid', "The connected GitHub token can't file issues in that repository");
  const issue = await createGithubIssue(deps, tokenFor(deps, ws, 'github'), repo.fullName, o.title, o.body);
  const t = now();
  return (o.commit ?? direct)(() => {
    run(db,
      `INSERT INTO github_issue_links (workspace_id, thread_id, comment_id, repo, number, url, title, state, state_reason, checked_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id, repo, number) DO UPDATE SET title = excluded.title`,
      ws, o.thread.id, o.commentId, issue.repo, issue.number, issue.url, issue.title || o.title, issue.state, issue.stateReason, t, o.actor.id, t);
    const row = one<IssueLinkRow>(db, 'SELECT * FROM github_issue_links WHERE thread_id = ? AND repo = ? AND number = ?', o.thread.id, issue.repo, issue.number)!;
    // The thread can go while GitHub answers; the issue still exists, so the link stays.
    if (getThread(db, o.thread.id)) {
      postThreadSystemMessage(deps, o.thread.id, 'GITHUB_ISSUE', o.actor, { linkId: row.id, repo: row.repo, number: row.number, url: row.url, title: row.title, commentId: o.commentId });
    }
    return row;
  });
}

// Brings the stored state of a thread's issues up to date when it's more than a minute old. A
// failure keeps the last known state; a refused token stops the round.
export async function refreshIssueStates(deps: Deps, threadId: number, workspaceId: number): Promise<void> {
  const { db } = deps;
  const stale = all<IssueLinkRow>(db, 'SELECT * FROM github_issue_links WHERE thread_id = ? AND checked_at < ? ORDER BY checked_at LIMIT ?', threadId, now() - STATE_TTL_S, REFRESH_PER_CALL);
  if (!stale.length || !connectionRow(db, workspaceId, 'github')) return;
  const token = tokenFor(deps, workspaceId, 'github');
  for (const link of stale) {
    try {
      const issue = await getGithubIssue(deps, token, link.repo, link.number);
      // No title: the comment the issue was made from is erased, so GitHub's copy of its words stays out.
      run(db,
        `UPDATE github_issue_links SET state = ?, state_reason = ?, title = CASE WHEN title = '' THEN '' ELSE ? END, checked_at = ? WHERE id = ?`,
        issue.state, issue.stateReason, issue.title || link.title, now(), link.id);
    } catch (err) {
      if (err instanceof IntegrationError && err.kind === 'auth') return;
      run(db, 'UPDATE github_issue_links SET checked_at = ? WHERE id = ?', now(), link.id);
    }
  }
}

export const issueLinks = (db: DB, threadId: number) =>
  all<IssueLinkRow>(db, 'SELECT * FROM github_issue_links WHERE thread_id = ? ORDER BY id', threadId);

// ---- Notion ----

export type DestinationRow = { channel_id: number; workspace_id: number; kind: DestinationKind; target_id: string; title: string; title_property: string | null; set_by: number | null; set_at: number };

export const destinationRow = (db: DB, channelId: number) => one<DestinationRow>(db, 'SELECT * FROM channel_notion_destinations WHERE channel_id = ?', channelId);

export const destinationJson = (r: DestinationRow) => ({
  object: 'notion_destination' as const, channelId: r.channel_id, kind: r.kind, id: r.target_id, title: r.title, setBy: r.set_by, setAt: r.set_at,
});

export type NotionSaved = { pageId: string; url: string; title: string; drafted: 'model' | 'text'; note: string | null };

const MAX_CONVERSATION_BLOCKS = 80;

function pageBlocks(notes: Drafted<Notes>, posts: TranscriptPost[], o: { link: string; threadTitle: string; savedBy: string }): Block[] {
  const n = notes.value;
  const blocks: Block[] = [];
  if (n.summary.trim()) {
    blocks.push(heading('Summary'));
    for (const p of n.summary.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean)) blocks.push(paragraph(p));
  }
  if (n.decisions.length) {
    blocks.push(heading('Decisions'));
    for (const d of n.decisions) blocks.push(bullet(d));
  }
  if (n.followUps.length) {
    blocks.push(heading('Follow-ups'));
    for (const f of n.followUps) blocks.push(todo(f.owner ? `${f.task} (${f.owner})` : f.task));
  }
  // Without the model's notes the page carries the conversation itself.
  if (notes.by === 'text') {
    blocks.push(heading('Conversation'));
    const said = posts.filter((p) => p.kind === 'post' && p.text.trim());
    for (const p of said.slice(-MAX_CONVERSATION_BLOCKS)) blocks.push(paragraph(`${p.author.name}: ${p.text.slice(0, 1900)}`));
  }
  blocks.push(linkParagraph('From Hidoki: ', o.threadTitle || 'thread', o.link));
  blocks.push(paragraph(`Saved by ${o.savedBy}, ${new Date().toISOString().slice(0, 10)}`));
  return blocks;
}

// Writes notes for a thread (summary, decisions, follow-ups and owners, a link back) to the Notion
// page or data source an admin chose for its channel, and posts a line in the thread saying so.
// The close-thread flow can call this as is. The caller has already checked that the person may
// see the thread; this checks again, so a direct call can't save a thread they can't read.
export async function saveThreadToNotion(deps: Deps, o: { threadId: number; actor: Actor; credential: Credential | null; model?: boolean; announce?: boolean; commit?: Commit }): Promise<NotionSaved> {
  const { db } = deps;
  const thread = getThread(db, o.threadId);
  if (!thread || thread.deleted || !canSeeThread(db, o.actor.id, thread.id)) throw new IntegrationError('not_found', 'Thread not found');
  const dest = destinationRow(db, thread.channel_id);
  if (!dest) throw new IntegrationError('not_configured', "No Notion page is set for this thread's channel. An admin can pick one in Integrations.");
  const token = tokenFor(deps, thread.workspace_id, 'notion');
  const viewer = { db, userId: o.actor.id, credential: o.credential, publicUrl: deps.config.publicUrl };
  const posts = transcriptPosts(viewer, thread, undefined);
  const { markdown } = fitTranscript(transcriptHeader(viewer, thread, posts), posts, TRANSCRIPT_CHARS);
  const notes = await draftNotes(deps, { workspaceId: thread.workspace_id, userId: o.actor.id, model: o.model ?? false, threadTitle: thread.title, transcript: markdown });
  const link = threadLink(deps, thread);
  const blocks = pageBlocks(notes, posts, { link, threadTitle: thread.title, savedBy: o.actor.name });
  const page = await createNotionPage(deps, token, { kind: dest.kind, id: dest.target_id, titleProperty: dest.title_property }, notes.value.title, blocks);
  (o.commit ?? direct)(() => {
    run(db, 'INSERT INTO thread_notion_pages (workspace_id, thread_id, page_id, url, saved_by, saved_at) VALUES (?, ?, ?, ?, ?, ?)',
      thread.workspace_id, thread.id, page.id, page.url, o.actor.id, now());
    if (o.announce !== false && getThread(db, thread.id)) {
      postThreadSystemMessage(deps, thread.id, 'NOTION_SAVED', o.actor, { url: page.url, title: notes.value.title, destination: dest.title });
    }
  });
  return { pageId: page.id, url: page.url, title: notes.value.title, drafted: notes.by, note: notes.note };
}
