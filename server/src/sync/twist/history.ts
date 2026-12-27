import { all, now, one, run, tx } from '../../db/db.ts';
import { absentIn, afterHole, holesBetween, mergeRanges, rangesFor, readByIndex, sizeOf, without, type Range } from '../../importers/twist/by-index.ts';
import { keepMaskPicture } from '../../importers/twist/mask-pictures.ts';
import { visibleUserIdsForConversation, visibleUserIdsForThread } from '../../permissions.ts';
import { blockers } from '../../services/blocks.ts';
import { recordMentions } from '../../services/notify.ts';
import { indexComment, indexMessage } from '../../services/search-index.ts';
import { mentionedUserIds } from '../../routes/threads.ts';
import { TwistFencedError, type TwistApi } from './api.ts';
import { fromTwistContent, localHash, remoteHash } from './content.ts';
import { breathe, findShort, heldPosts, historyRow, POSTS, rangesOf, retryAfter, type HeldPost, type HistoryKind, type HistoryRow } from './history-store.ts';
import {
  activeMembers, applyTx, attachmentsIn, bindNativeTwin, channelAudience, conversationReader, ensureMembers, ensureUsers, localGroups, localUser, localUsers, maskOf,
  reactionUsers, systemOf, threadChanged, type SyncCtx,
} from './pull.ts';
import { quarantineCandidate } from './push.ts';
import { inScope, localIdOf, mapByLocal, mapBySource, putMap, setMap, SOURCE, syncLog } from './store.ts';

type Any = Record<string, any>;

// Reads the older part of conversations and threads that came over short, a few pages each cycle, and puts
// the posts where they belong. The regular pull reads only the newest posts of a long one and leaves the
// rest to this, so its length costs live sync nothing, and what an earlier version left out is found and
// read the same way.
//
// Old posts arrive quietly: no events per post, notifications, emails, pushes or webhooks, nothing marked
// unread that was read, and no change to when the conversation was last active.

export type HistoryBudget = { pages: number; ms: number };

const CHECK_EVERY = 7 * 86400;
const RETRY = 600;
const BLOCKED_RETRY = 6 * 3600;

export async function readHistory(ctx: SyncCtx, budget: HistoryBudget): Promise<void> {
  const { db, wsId } = ctx;
  const checked = one<{ at: number | null }>(db, 'SELECT history_checked_at AS at FROM twist_sync WHERE workspace_id = ?', wsId)?.at ?? 0;
  if (checked < now() - CHECK_EVERY) await findShort(db, wsId, (fn) => applyTx(ctx, fn));
  const left = { pages: budget.pages, until: Date.now() + budget.ms };
  const units = all<HistoryRow>(db,
    "SELECT * FROM twist_history WHERE workspace_id = ? AND status IN ('open', 'waiting') AND next_at <= ? ORDER BY updated_at, kind, local_id LIMIT ?", wsId, now(), budget.pages);
  for (const unit of units) {
    if (left.pages <= 0 || Date.now() >= left.until) return;
    try {
      await readUnit(ctx, unit, left);
    } catch (err: any) {
      if (err instanceof TwistFencedError) throw err;
      postpone(ctx, unit, 'Could not read older Twist posts: ' + err.message, RETRY);
      if (err?.status === 429) return;
    }
  }
}

function postpone(ctx: SyncCtx, unit: HistoryRow, why: string, seconds: number) {
  const { kind, local_id: localId } = unit;
  tx(ctx.db, () => {
    if (historyRow(ctx.db, ctx.wsId, kind, localId)?.error !== why) {
      syncLog(ctx.db, ctx.wsId, 'error', why + '; trying again later', { kind: POSTS[kind].container, localId });
    }
    run(ctx.db, 'UPDATE twist_history SET error = ?, next_at = ?, updated_at = ? WHERE workspace_id = ? AND kind = ? AND local_id = ?',
      why, now() + seconds, now(), ctx.wsId, kind, localId);
  });
}

// changed says why posts read from there can't be written after all: who can see them here, or whether
// they sync at all, may be different by the time Twist has answered.
type Source = { api: TwistApi; twistId: number; newest: number; changed: () => string | null };

// Where a unit can be read from right now, or why it can't be; null when it's gone from here. The people in it have to be the same on both sides.
async function sourceOf(ctx: SyncCtx, kind: HistoryKind, localId: number): Promise<Source | string | null> {
  const { db, wsId } = ctx;
  const { container } = POSTS[kind];
  const m = mapByLocal(db, wsId, container, localId);
  if (!m) return null;
  if (m.suspended) return m.suspended;
  const newest = (o: Any) => (Number.isInteger(o.last_obj_index) ? o.last_obj_index as number : -1);
  if (kind === 'message') {
    if (!inScope(db, wsId, { conversationId: localId })) return "conversations aren't synced";
    const api = conversationReader(ctx, localId);
    if (!api) return 'nobody in it has a working Twist connection';
    const v = await api.get<Any>('conversations/getone', { id: m.source_id });
    await ensureMembers(ctx, v.user_ids);
    const changed = () => {
      const now = mapByLocal(db, wsId, container, localId);
      if (!now || now.suspended || !inScope(db, wsId, { conversationId: localId })) return 'syncing it just stopped';
      const there = localUsers(ctx, v.user_ids);
      const here = new Set(all<{ user_id: number }>(db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', localId).map((r) => r.user_id));
      return there.length !== v.user_ids?.length || there.length !== here.size || there.some((u) => !here.has(u)) ? 'the people in the Twist conversation differ from the people here' : null;
    };
    return changed() ?? { api, twistId: m.source_id, newest: newest(v), changed };
  }
  const channelId = one<{ c: number }>(db, 'SELECT channel_id AS c FROM threads WHERE id = ? AND deleted = 0', localId)?.c;
  if (channelId === undefined) return null;
  if (!inScope(db, wsId, { channelId })) return "its channel isn't synced";
  const t = await ctx.api.get<Any>('threads/getone', { id: m.source_id });
  if (t.deleted || localIdOf(db, wsId, 'channel', t.channel_id) !== channelId) return 'its channel differs from the one in Twist';
  const suspended = mapBySource(db, wsId, 'channel', t.channel_id)?.suspended;
  if (suspended) return suspended;
  const remote = await channelAudience(ctx, t.channel_id, channelId, true);
  if (!remote) return 'its channel differs from the one in Twist';
  const changed = () => threadChanged(ctx, m.source_id, localId, channelId, remote);
  return changed() ?? { api: ctx.api, twistId: m.source_id, newest: newest(t), changed };
}

async function readUnit(ctx: SyncCtx, unit: HistoryRow, left: { pages: number; until: number }) {
  const { db, wsId } = ctx;
  const { kind, local_id: localId } = unit;
  left.pages--;
  const source = await sourceOf(ctx, kind, localId);
  if (source === null) return void applyTx(ctx, () => run(db, "UPDATE twist_history SET status = 'done', missing = 0, withheld = 0 WHERE workspace_id = ? AND kind = ? AND local_id = ?", wsId, kind, localId));
  if (typeof source === 'string') return postpone(ctx, unit, 'Older Twist posts are waiting: ' + source, BLOCKED_RETRY);
  const held = await heldPosts(db, wsId, kind, localId);
  if (!held.length) return readEmpty(ctx, unit, source, left);
  if (unit.status === 'waiting') {
    applyTx(ctx, () => run(db, "UPDATE twist_history SET status = 'open', unsettled = '[]', error = NULL WHERE workspace_id = ? AND kind = ? AND local_id = ?", wsId, kind, localId));
  }
  for (;;) {
    const row = historyRow(db, wsId, kind, localId)!;
    const missing = without(holesBetween(held), rangesOf(row.absent));
    const holes = without(missing, rangesOf(row.unsettled));
    if (!holes.length) return finish(ctx, unit, source, missing);
    if (left.pages <= 0 || Date.now() >= left.until) return;
    let settled = false;
    // Every range for this hole, even past the budget, or a small budget would never get to the last one.
    for (const range of rangesFor(held, holes)) {
      left.pages--;
      const rows = await readByIndex((p, q) => source.api.get(p, q), kind, source.twistId, range);
      await ensureUsers(ctx, rows.flatMap((r) => [r.creator, ...(r.recipients ?? []), ...reactionUsers(r)]));
      // Asked again after the read: these posts may have been written after someone left or joined.
      const still = await sourceOf(ctx, kind, localId);
      if (still === null) return;
      if (typeof still === 'string') return postpone(ctx, unit, 'Older Twist posts are waiting: ' + still, BLOCKED_RETRY);
      const answer = await writeAnswer(ctx, kind, localId, still, held, rows);
      if (answer.waiting) return postpone(ctx, unit, 'Older Twist posts are waiting: ' + answer.waiting, RETRY);
      if ((settled = answer.settled)) break;
    }
    if (!settled) {
      applyTx(ctx, () => run(db, 'UPDATE twist_history SET unsettled = ? WHERE workspace_id = ? AND kind = ? AND local_id = ?',
        JSON.stringify(mergeRanges([...rangesOf(row.unsettled), holes.at(-1)!])), wsId, kind, localId));
    }
  }
}

// Nothing of it is here. The regular pull brings the newest posts, and readUnit the ones before them. When Twist
// returns only deleted ones, there's nothing to bring: their positions are settled, newest first.
async function readEmpty(ctx: SyncCtx, unit: HistoryRow, source: Source, left: { pages: number; until: number }) {
  const { db, wsId } = ctx;
  const { kind, local_id: localId } = unit;
  for (;;) {
    const row = historyRow(db, wsId, kind, localId)!;
    const missing = without(source.newest < 0 ? [] : [[0, source.newest]], rangesOf(row.absent));
    if (!missing.length) return finish(ctx, unit, source, []);
    const rows = await readByIndex((p, q) => source.api.get(p, q), kind, source.twistId, [0, missing.at(-1)![1]]);
    left.pages--;
    if (rows.some((r) => !r.deleted && !r.is_deleted)) {
      ctx.dirty[kind === 'message' ? 'conversations' : 'threads'].add(source.twistId);
      // The pull was asked in the last cycle and brought none of it: ask less and less often.
      if (unit.status === 'open' && row.tries) return finish(ctx, unit, source, missing, []);
      applyTx(ctx, () => run(db, "UPDATE twist_history SET status = 'open', unsettled = '[]', tries = max(tries, 1), next_at = 0 WHERE workspace_id = ? AND kind = ? AND local_id = ?", wsId, kind, localId));
      return;
    }
    const holes = without(missing, mergeRanges([...absentIn(rows), ...rows.map((r): Range => [r.obj_index, r.obj_index])]));
    if (sizeOf(holes) === sizeOf(missing)) return finish(ctx, unit, source, missing, []);
    applyTx(ctx, () => run(db, "UPDATE twist_history SET status = 'open', absent = ?, missing = ?, tries = 0 WHERE workspace_id = ? AND kind = ? AND local_id = ?",
      JSON.stringify(mergeRanges([...rangesOf(row.absent), ...without(missing, holes)])), sizeOf(holes), wsId, kind, localId));
    if (holes.length && (left.pages <= 0 || Date.now() >= left.until)) return;
  }
}

// Ends a read. What Twist neither returned nor showed to be gone stays open: it's reported as missing and
// asked for again later.
//
// Only a row marked deleted, or an older post, settles a position before the first post. The proof further in
// is an answer with a post from either side, and there's none before the start: Twist answers the same when it
// holds posts back, as it does for an old plan. So without one they're reported as missing.
function finish(ctx: SyncCtx, unit: HistoryRow, source: Source, holes: Range[], asked = holes) {
  const { db, wsId } = ctx;
  const { kind, local_id: localId } = unit;
  const { container } = POSTS[kind];
  applyTx(ctx, () => {
    const row = historyRow(db, wsId, kind, localId)!;
    const missing = sizeOf(holes);
    const withheld = holes[0]?.[0] === 0 ? holes[0][1] + 1 : 0;
    run(db, `UPDATE twist_history SET status = ?, missing = ?, withheld = ?, unsettled = ?, tries = ?, next_at = ?, added = 0, error = NULL, updated_at = ?
      WHERE workspace_id = ? AND kind = ? AND local_id = ?`,
      missing ? 'waiting' : 'done', missing, withheld, JSON.stringify(asked), missing ? row.tries + 1 : 0, missing ? now() + retryAfter(row.tries) : 0, now(), wsId, kind, localId);
    const ref = { kind: container, localId, twistId: source.twistId };
    if (row.added) {
      syncLog(db, wsId, 'info', `Read ${row.added.toLocaleString('en-US')} older posts of a Twist ${container}`, ref);
      announce(ctx, kind, localId);
    }
    if (missing && row.tries === 0) {
      const which = withheld === missing ? 'the first ' : '';
      syncLog(db, wsId, 'error', `Twist doesn't return ${which}${missing.toLocaleString('en-US')} ${missing === 1 ? 'post' : 'posts'} of this ${container}, though it counts ${missing === 1 ? 'it' : 'them'}; asking again later`, ref);
    }
  });
}

// Positions changed, or older posts were added below what an app has loaded: apps have to load it again.
function announce(ctx: SyncCtx, kind: HistoryKind, localId: number) {
  if (kind === 'message') ctx.deps.events.toConversation(localId, 'conversation.renumbered', { id: localId });
  else ctx.deps.events.toThread(localId, 'thread.renumbered', { id: localId });
}

// Posts written before the server gets to answer others again.
const WRITE_STEP = 10;

// Writes what one answer from Twist settles: the posts it returned, a few at a time, and then which positions
// have none. A stop in between leaves the chat in order, with the rest still missing. Whether it settled
// anything, and why the rest has to wait, if it does.
async function writeAnswer(ctx: SyncCtx, kind: HistoryKind, localId: number, source: Source, held: HeldPost[], rows: Any[]): Promise<{ settled: boolean; waiting?: string }> {
  const { db, wsId } = ctx;
  const { table, parent } = POSTS[kind];
  const here = new Set(held.map((h) => h.i));
  const gone: Range[] = [];
  let settled = false;
  let unsure = false;
  const add = (i: number, id: number) => {
    held.splice(afterHole(held, [i, i]), 0, { i, id, live: true });
    settled = true;
  };
  for (let n = 0; n < rows.length;) {
    const waiting = applyTx(ctx, () => {
      const changed = source.changed();
      if (changed) return changed;
      let written = 0;
      for (; n < rows.length && written < WRITE_STEP; n++) {
        const r = rows[n]!;
        if (here.has(r.obj_index)) continue;
        const known = mapBySource(db, wsId, kind, r.id);
        if (known) {
          if (one(db, `SELECT 1 FROM ${table} WHERE id = ? AND ${parent} = ?`, known.local_id, localId)) {
            // Here already, only its position in Twist wasn't known.
            setMap(db, wsId, kind, r.id, { remote_index: r.obj_index });
            add(r.obj_index, known.local_id);
          } else gone.push([r.obj_index, r.obj_index]);
        } else if (r.deleted || r.is_deleted) {
          gone.push([r.obj_index, r.obj_index]);
        } else if (quarantineCandidate(ctx, kind, r, source.twistId)) {
          unsure = true;
        } else if (kind === 'comment' && twinOf(ctx, r, localId)) {
          add(r.obj_index, mapBySource(db, wsId, kind, r.id)!.local_id);
        } else {
          const { id, moved } = insertOld(ctx, kind, localId, held, r);
          add(r.obj_index, id);
          run(db, 'UPDATE twist_history SET added = added + 1 WHERE workspace_id = ? AND kind = ? AND local_id = ?', wsId, kind, localId);
          // Moving a long chat takes a while itself.
          written = moved ? WRITE_STEP : written + 1;
        }
      }
      return null;
    });
    if (waiting) return { settled, waiting };
    await breathe();
  }
  applyTx(ctx, () => {
    const row = historyRow(db, wsId, kind, localId)!;
    const holes = without(holesBetween(held), rangesOf(row.absent));
    const left = without(holes, mergeRanges([...absentIn(rows), ...gone]));
    const absent = without(holes, left);
    if (absent.length) settled = true;
    run(db, 'UPDATE twist_history SET absent = ?, missing = ?, tries = ?, error = NULL, updated_at = ? WHERE workspace_id = ? AND kind = ? AND local_id = ?',
      JSON.stringify(mergeRanges([...rangesOf(row.absent), ...absent])), sizeOf(left), settled ? 0 : row.tries, now(), wsId, kind, localId);
  });
  return { settled, waiting: unsure ? 'one of them may be a post sent from here that is still being checked' : undefined };
}

function twinOf(ctx: SyncCtx, c: Any, threadId: number): boolean {
  const system = systemOf(ctx, c.system_message);
  return !!system && bindNativeTwin(ctx, c, threadId, system);
}

// Puts an old post at its place among the ones here. The post after a hole keeps its place relative to
// everything newer; when there's no room for the hole before it, it and everything newer move up by what's
// lacking, once for the whole hole, so the posts after this one fit without another move.
function insertOld(ctx: SyncCtx, kind: HistoryKind, localId: number, held: HeldPost[], post: Any): { id: number; moved: boolean } {
  const { db } = ctx;
  const { table, parent } = POSTS[kind];
  const next = afterHole(held, [post.obj_index, post.obj_index]);
  const after = held[next]!;
  const before = held[next - 1];
  let pos = one<{ pos: number }>(db, `SELECT obj_index AS pos FROM ${table} WHERE id = ? AND ${parent} = ?`, after.id, localId)?.pos;
  if (pos === undefined) throw new Error('the post after them was removed here meanwhile');
  const last = one<{ p: number | null }>(db, `SELECT max(obj_index) AS p FROM ${table} WHERE ${parent} = ? AND obj_index < ?`, localId, pos)?.p ?? (kind === 'message' ? -1 : 0);
  const lacking = after.i - (before?.i ?? -1) - 1 - (pos - 1 - last);
  if (lacking > 0) {
    moveUp(ctx, kind, localId, pos, lacking, !before);
    pos += lacking;
    announce(ctx, kind, localId);
  }
  return { id: insertPost(ctx, kind, localId, post, pos - (after.i - post.obj_index)), moved: lacking > 0 };
}

// Moves the posts from a position on up, with everything that refers to a position: how far people have
// read, the newest position, the version an inbox sorting was made for, and read marks waiting to go to Twist.
function moveUp(ctx: SyncCtx, kind: HistoryKind, localId: number, from: number, by: number, head: boolean) {
  const { db, wsId } = ctx;
  const { table, parent, containers } = POSTS[kind];
  // Someone who had read up to a missing beginning has nothing new to read in it. Posts missing further
  // in stay unread for someone who hadn't got past them.
  const read = head ? from - 1 : from;
  const last = one<{ p: number }>(db, `SELECT max(obj_index) AS p FROM ${table} WHERE ${parent} = ?`, localId)!.p;
  if (from + by > last) {
    run(db, `UPDATE ${table} SET obj_index = obj_index + ? WHERE ${parent} = ? AND obj_index >= ?`, by, localId, from);
  } else {
    // Two steps where old and new positions overlap: they're unique, and SQLite checks that row by row.
    run(db, `UPDATE ${table} SET obj_index = -(obj_index + ?) - 1 WHERE ${parent} = ? AND obj_index >= ?`, by, localId, from);
    run(db, `UPDATE ${table} SET obj_index = -obj_index - 1 WHERE ${parent} = ? AND obj_index < 0`, localId);
  }
  run(db, `UPDATE ${containers} SET last_obj_index = last_obj_index + ? WHERE id = ?`, by, localId);
  run(db, `UPDATE ${kind === 'message' ? 'conversation_users' : 'thread_user_state'} SET last_read_obj_index = last_read_obj_index + ? WHERE ${parent} = ? AND last_read_obj_index >= ?`, by, localId, read);
  if (kind === 'comment') run(db, 'UPDATE inbox_triage SET version = version + ? WHERE thread_id = ? AND version >= ?', by, localId, from);
  run(db,
    `UPDATE twist_outbox SET payload = json_set(payload, '$.objIndex', json_extract(payload, '$.objIndex') + ?)
     WHERE workspace_id = ? AND kind = ? AND local_id = ? AND status IN ('pending', 'paused', 'sending', 'uncertain') AND json_extract(payload, '$.objIndex') >= ?`,
    by, wsId, kind === 'message' ? 'conversation_state' : 'thread_state', localId, read);
  run(db, `UPDATE twist_history SET renumbered = renumbered + 1, stale_from = min(coalesce(stale_from, ?1), ?1), stale_to = max(coalesce(stale_to, ?2), ?2)
    WHERE workspace_id = ?3 AND kind = ?4 AND local_id = ?5`, from, last, wsId, kind, localId);
}

// The people an old post mentions, as for a new one: those who can see it, without its author or anyone who
// blocked them. Only those who had read past it, so nobody gets an unread mention years later.
function mentionedHere(ctx: SyncCtx, kind: HistoryKind, localId: number, position: number, content: string, creator: number | null, masked: boolean): number[] {
  const { db, wsId } = ctx;
  const mentioned = mentionedUserIds(db, wsId, content);
  if (!mentioned.length) return [];
  const visible = kind === 'message' ? visibleUserIdsForConversation(db, localId) : visibleUserIdsForThread(db, localId);
  const blocking = creator === null ? new Set<number>() : blockers(db, creator, visible);
  const states = kind === 'message' ? 'conversation_users' : 'thread_user_state';
  return mentioned.filter((u) => visible.includes(u) && !blocking.has(u) && (u !== creator || (masked && kind === 'message'))
    && one(db, `SELECT 1 FROM ${states} WHERE ${POSTS[kind].parent} = ? AND user_id = ? AND last_read_obj_index >= ?`, localId, u, position));
}

function insertPost(ctx: SyncCtx, kind: HistoryKind, localId: number, p: Any, position: number): number {
  const { db, wsId } = ctx;
  const content = fromTwistContent(ctx.link, p.content ?? '');
  const creator = localUser(ctx, p.creator);
  const mask = maskOf(ctx, p.system_message);
  const system = systemOf(ctx, p.system_message);
  const shared = [creator, content, p.posted_ts ?? 0, p.last_edited_ts ?? null, position, mask && JSON.stringify(mask), JSON.stringify(attachmentsIn(p.attachments)), system];
  let id: number;
  if (kind === 'message') {
    id = Number(run(db,
      `INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, last_edited_at, obj_index, mask, attachments, system_message)
       VALUES ((SELECT coalesce(max(id), 0) + 1 FROM conversation_messages), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, localId, wsId, ...shared).lastInsertRowid);
    indexMessage(db, { id, workspace_id: wsId, conversation_id: localId, content });
  } else {
    const channelId = one<{ c: number }>(db, 'SELECT channel_id AS c FROM threads WHERE id = ?', localId)!.c;
    id = Number(run(db,
      `INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, last_edited_at, obj_index, mask, attachments, system_message, recipients, groups)
       VALUES ((SELECT coalesce(max(id), 0) + 1 FROM comments), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, localId, channelId, wsId, ...shared,
      JSON.stringify(localUsers(ctx, p.recipients, activeMembers(ctx))), JSON.stringify(localGroups(ctx, p.groups))).lastInsertRowid);
    indexComment(db, { id, workspace_id: wsId, channel_id: channelId, content });
    if (!system) run(db, 'UPDATE threads SET comment_count = comment_count + 1 WHERE id = ?', localId);
    if (!system && creator !== null) run(db, 'INSERT OR IGNORE INTO thread_participants (thread_id, user_id) VALUES (?, ?)', localId, creator);
  }
  putMap(db, wsId, kind, p.id, id, {
    origin: 'twist', remote_hash: remoteHash(p), local_hash: localHash(one<Any>(db, `SELECT * FROM ${POSTS[kind].table} WHERE id = ?`, id)!),
    remote_edited_at: p.last_edited_ts ?? null, remote_index: p.obj_index, remote_reactions: JSON.stringify(p.reactions ?? {}),
  });
  keepMaskPicture(db, wsId, kind, id);
  for (const [emoji, users] of Object.entries((p.reactions ?? {}) as Any)) {
    for (const uid of localUsers(ctx, users)) {
      run(db, 'INSERT OR IGNORE INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)', kind, id, uid, emoji, p.posted_ts ?? 0);
    }
  }
  recordMentions(db, { workspaceId: wsId, userIds: mentionedHere(ctx, kind, localId, position, content, creator, mask !== null), targetType: kind, targetId: id, at: p.posted_ts });
  return id;
}
