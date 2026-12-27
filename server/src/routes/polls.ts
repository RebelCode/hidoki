import { z } from 'zod';
import type { Target } from '../api/boundary.ts';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { channelFenced } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import type { PollRow } from '../db/rows.ts';
import { forbidden, notFound } from '../errors.ts';
import { canSeeConversation, canSeeThread, isAdmin } from '../permissions.ts';
import { closePoll, getPoll, isOpen, pollJson, publishPoll, setVotes } from '../services/polls.ts';
import { idParams, refuseArchived, requireScope } from './threads.ts';

// Polls: read one, vote, close. A poll is created with its post (the poll field on threads,
// comments and messages). Anyone who can see the post can read the poll and vote; only people
// vote, so "n of m voted" counts people. The creator or an admin closes it.

type Ctx = HandlerContext<any, any, any>;

const int = () => z.number().int();

export const pollSchema = () => z.object({
  object: z.literal('poll'),
  id: int(),
  workspaceId: int(),
  targetType: z.enum(['thread', 'comment', 'message']),
  targetId: int(),
  threadId: int().nullable(),
  conversationId: int().nullable(),
  creator: int(),
  question: z.string(),
  multiple: z.boolean(),
  anonymous: z.boolean(),
  addToSummary: z.boolean(),
  closesAt: int().nullable(),
  closedAt: int().nullable(),
  closed: z.boolean(),
  options: z.array(z.object({ id: int(), label: z.string(), count: int(), voterIds: z.array(int()).optional() })),
  voters: int(),
  eligible: int(),
  myOptionIds: z.array(int()).optional(),
  winners: z.array(int()),
});

const readScope = (p: PollRow) => (p.target_type === 'message' ? 'messages:read' : 'threads:read');
const writeScope = (p: PollRow) => (p.target_type === 'message' ? 'messages:write' : 'threads:write');

// Whether the post the poll sits on is there and the caller can see it.
function seesPost(ctx: Ctx, p: PollRow): boolean {
  const { db } = ctx.deps;
  const userId = ctx.user!.id;
  if (p.target_type === 'message') {
    const live = one(db, 'SELECT 1 FROM conversation_messages WHERE id = ? AND deleted = 0', p.target_id);
    return !!live && p.conversation_id != null && canSeeConversation(db, userId, p.conversation_id);
  }
  if (p.target_type === 'comment' && !one(db, 'SELECT 1 FROM comments WHERE id = ? AND deleted = 0', p.target_id)) return false;
  return p.thread_id != null && canSeeThread(db, userId, p.thread_id);
}

function boundaryTarget(ctx: Ctx, p: PollRow): Target {
  if (p.thread_id != null) {
    const channelId = one<{ c: number }>(ctx.deps.db, 'SELECT channel_id AS c FROM threads WHERE id = ?', p.thread_id)!.c;
    return { type: p.target_type, id: p.target_id, workspaceId: p.workspace_id, channelId };
  }
  // A channel list names channels only, so a channel-limited credential has no conversations.
  if (ctx.credential && channelFenced(ctx.credential)) throw notFound('Poll not found');
  return { type: p.target_type, id: p.target_id, workspaceId: p.workspace_id, conversationId: p.conversation_id };
}

// The poll, visible to the caller and inside the credential's limits; 404 otherwise.
function loadPoll(ctx: Ctx, id: number): { poll: PollRow; target: Target } {
  const poll = getPoll(ctx.deps.db, id);
  if (!poll || !seesPost(ctx, poll)) throw notFound('Poll not found');
  requireScope(ctx.credential, readScope(poll));
  const target = boundaryTarget(ctx, poll);
  ctx.authorize(target);
  return { poll, target };
}

const closedProblem = () => problem('conflict', { code: 'poll_closed', detail: 'This poll has closed' });

let operations: RouteEntry[] | undefined;

export default function pollOperations(): RouteEntry[] {
  return (operations ??= build());
}

function build(): RouteEntry[] {
  const get = defineRoute({
    operationId: 'getPoll',
    method: 'GET',
    path: '/polls/:id',
    summary: 'Read a poll: its options, counts and your own votes',
    tags: ['polls'],
    mcp: true,
    params: idParams(),
    responses: { 200: pollSchema() },
    problems: ['not-found'],
    handler: (ctx) => {
      const { poll } = loadPoll(ctx, ctx.input.params.id);
      return { body: pollJson(ctx.deps.db, poll, ctx.user!.id) };
    },
  });

  const vote = defineRoute({
    operationId: 'votePoll',
    method: 'PUT',
    path: '/polls/:id/votes',
    summary: 'Set your votes in a poll; an empty list removes your vote',
    tags: ['polls'],
    mcp: true,
    params: idParams(),
    body: z.object({ optionIds: z.array(z.number().int().positive()).max(10) }),
    responses: { 200: pollSchema() },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const { poll, target } = loadPoll(ctx, input.params.id);
      requireScope(ctx.credential, writeScope(poll));
      // Only people vote, so "n of m voted" stays a count of people.
      if (one<{ kind: string }>(db, 'SELECT kind FROM users WHERE id = ?', user.id)?.kind !== 'human') throw forbidden('Only people can vote in polls');
      if (poll.thread_id != null) refuseArchived(db, one<{ c: number }>(db, 'SELECT channel_id AS c FROM threads WHERE id = ?', poll.thread_id)!.c);
      if (!isOpen(poll)) throw closedProblem();
      const fresh = ctx.mutate(target, () => {
        const current = getPoll(db, poll.id)!;
        if (!isOpen(current)) throw closedProblem();
        setVotes(db, current, user.id, input.body.optionIds);
        noteAudit(ctx.requestId, { targetType: 'poll', targetId: poll.id, anonymous: !!current.anonymous });
        publishPoll(deps, current, [user.id]);
        return current;
      });
      return { body: pollJson(db, fresh, user.id) };
    },
  });

  const close = defineRoute({
    operationId: 'closePoll',
    method: 'POST',
    path: '/polls/:id/close',
    summary: 'Close a poll now (its creator or an admin)',
    tags: ['polls'],
    mcp: true,
    params: idParams(),
    responses: { 200: pollSchema() },
    problems: ['not-found', 'forbidden'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      const { poll, target } = loadPoll(ctx, input.params.id);
      requireScope(ctx.credential, writeScope(poll));
      if (poll.creator !== user.id && !isAdmin(db, poll.workspace_id, user.id)) throw forbidden("Only the poll's creator or an admin can close it");
      if (poll.closed_at == null) {
        ctx.mutate(target, () => {
          closePoll(deps, poll.id, user.id);
          noteAudit(ctx.requestId, { targetType: 'poll', targetId: poll.id });
        });
      }
      return { body: pollJson(db, getPoll(db, poll.id)!, user.id) };
    },
  });

  return [get, vote, close];
}
