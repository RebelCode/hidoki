import { z } from 'zod';
import { all, now, one, run, type DB } from '../db/db.ts';
import { notFound } from '../errors.ts';
import { isLegacy, legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import type { Target as BoundaryTarget } from '../api/boundary.ts';
import { channelFenced } from '../auth/credentials.ts';
import { canSeeConversation, canSeeThread } from '../permissions.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { reactionsSchema, refuseArchived, requireScope } from './threads.ts';

export type ReactionTarget = 'thread' | 'comment' | 'message';
export type Reactions = Record<string, number[]>;

export function reactionsFor(db: DB, targetType: ReactionTarget, ids: number[]): Map<number, Reactions> {
  const out = new Map<number, Reactions>();
  if (ids.length === 0) return out;
  const rows = all<{ target_id: number; emoji: string; user_id: number }>(db,
    `SELECT target_id, emoji, user_id FROM reactions
     WHERE target_type = ? AND target_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, user_id`,
    targetType, JSON.stringify(ids));
  for (const r of rows) {
    let map = out.get(r.target_id);
    if (!map) out.set(r.target_id, (map = Object.create(null) as Reactions));
    (map[r.emoji] ??= []).push(r.user_id);
  }
  return out;
}

export type NamedReactions = Record<string, { id: number; name: string }[]>;

export function nameReactions(reactions: Reactions, nameOf: (id: number) => string): NamedReactions {
  const out: NamedReactions = Object.create(null);
  for (const [emoji, ids] of Object.entries(reactions)) out[emoji] = ids.map((id) => ({ id, name: nameOf(id) }));
  return out;
}

export function reactionsLine(reactions: NamedReactions): string {
  const parts = Object.entries(reactions).filter(([, who]) => who.length).map(([emoji, who]) => `${emoji} ${who.map((w) => w.name).join(', ')}`);
  return parts.length ? `Reactions: ${parts.join(' · ')}` : '';
}

// Reactions for a mixed list of targets, keyed "type:id".
export function reactionsForTargets(db: DB, targets: { type: ReactionTarget; id: number }[]): (type: ReactionTarget, id: number) => Reactions {
  const found = new Map<string, Reactions>();
  for (const type of ['thread', 'comment', 'message'] as const) {
    const ids = [...new Set(targets.filter((t) => t.type === type).map((t) => t.id))];
    for (const [id, r] of reactionsFor(db, type, ids)) found.set(`${type}:${id}`, r);
  }
  return (type, id) => found.get(`${type}:${id}`) ?? {};
}

export function reactionsOf(db: DB, targetType: ReactionTarget, id: number): Reactions {
  return reactionsFor(db, targetType, [id]).get(id) ?? Object.create(null);
}

type Target = { workspaceId: number; threadId: number | null; conversationId: number | null };

export function reactionTarget(db: DB, userId: number, targetType: ReactionTarget, targetId: number): Target {
  if (targetType === 'thread') {
    const t = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM threads WHERE id = ? AND deleted = 0', targetId);
    if (t && canSeeThread(db, userId, targetId)) return { workspaceId: t.workspace_id, threadId: targetId, conversationId: null };
  } else if (targetType === 'comment') {
    const c = one<{ workspace_id: number; thread_id: number }>(db,
      'SELECT workspace_id, thread_id FROM comments WHERE id = ? AND deleted = 0', targetId);
    if (c && canSeeThread(db, userId, c.thread_id)) return { workspaceId: c.workspace_id, threadId: c.thread_id, conversationId: null };
  } else {
    const m = one<{ workspace_id: number; conversation_id: number }>(db,
      'SELECT workspace_id, conversation_id FROM conversation_messages WHERE id = ? AND deleted = 0', targetId);
    if (m && canSeeConversation(db, userId, m.conversation_id)) {
      return { workspaceId: m.workspace_id, threadId: null, conversationId: m.conversation_id };
    }
  }
  throw notFound('Not found');
}

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u{20E3}/u;

export function isReactionKey(value: string): boolean {
  if (/^:[a-z0-9_+-]{1,60}:$/.test(value)) return true;
  return EMOJI.test(value) && !/[\s\p{Cc}]/u.test(value) && !/[A-Za-z]/.test(value);
}

const bodySchema = z.object({
  targetType: z.enum(['thread', 'comment', 'message']),
  targetId: z.number().int().positive(),
  emoji: z.string().max(64).refine(isReactionKey, 'emoji must be an emoji or a :shortcode:'),
});

let operations: RouteEntry[] | undefined;

// Built on first use: these modules import each other, so nothing imported runs at load time.
export default function reactionOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const change = (add: boolean) => defineRoute({
    operationId: add ? 'addReaction' : 'removeReaction',
    method: add ? 'POST' : 'DELETE',
    path: '/reactions',
    summary: add ? 'React to a thread, comment or message' : 'Remove your reaction',
    tags: ['reactions'],
    scopes: ['reactions:write'],
    mcp: true,
    body: bodySchema,
    responses: { 200: z.object({ object: z.literal('reactions'), targetType: z.enum(['thread', 'comment', 'message']), targetId: z.number().int(), reactions: reactionsSchema() }) },
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db, events } = deps;
      const user = ctx.user!;
      const body = input.body;
      // Reacting reads the target, so it needs the target's read scope and visibility too.
      requireScope(ctx.credential, body.targetType === 'message' ? 'messages:read' : 'threads:read');
      const target = reactionTarget(db, user.id, body.targetType, body.targetId);
      let boundaryTarget: BoundaryTarget;
      if (target.threadId) {
        const channelId = one<{ c: number }>(db, 'SELECT channel_id AS c FROM threads WHERE id = ?', target.threadId)!.c;
        refuseArchived(db, channelId);
        boundaryTarget = { type: body.targetType, id: body.targetId, workspaceId: target.workspaceId, channelId };
      } else {
        // A channel list names channels only, so a channel-limited credential has no conversations.
        if (ctx.credential && channelFenced(ctx.credential)) throw notFound('Not found');
        boundaryTarget = { type: body.targetType, id: body.targetId, workspaceId: target.workspaceId, conversationId: target.conversationId };
      }
      const reactions = ctx.mutate(boundaryTarget, () => {
        const changed = add
          ? run(db, 'INSERT OR IGNORE INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)',
            body.targetType, body.targetId, user.id, body.emoji, now()).changes
          : run(db, 'DELETE FROM reactions WHERE target_type = ? AND target_id = ? AND user_id = ? AND emoji = ?',
            body.targetType, body.targetId, user.id, body.emoji).changes;
        if (add && target.threadId) run(db, 'INSERT OR IGNORE INTO thread_participants (thread_id, user_id) VALUES (?, ?)', target.threadId, user.id);
        if (changed) {
          enqueueTwist(db, target.workspaceId, {
            kind: 'reaction', localId: body.targetId, op: add ? 'add' : 'remove', userId: user.id, payload: { targetType: body.targetType, emoji: body.emoji },
          });
        }
        const reactions = reactionsOf(db, body.targetType, body.targetId);
        const data = { targetType: body.targetType, targetId: body.targetId, reactions };
        if (target.threadId) events.toThread(target.threadId, 'reaction.updated', data);
        else events.toConversation(target.conversationId!, 'reaction.updated', data);
        return reactions;
      });
      return { body: isLegacy(ctx) ? { reactions } : { object: 'reactions', targetType: body.targetType, targetId: body.targetId, reactions } };
    },
  });

  return [change(true), change(false)];
}
