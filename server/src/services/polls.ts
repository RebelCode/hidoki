import { MAX_CLOSE_AHEAD_SEC, type PollInput } from './poll-input.ts';
import { problem } from '../api/problems.ts';
import { all, jsonParse, now, one, run, tx, type DB } from '../db/db.ts';
import type { PollRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { visibleUserIdsForConversation, visibleUserIdsForThread } from '../permissions.ts';
import { plainText } from './content.ts';
import { eventLogFor } from './event-log.ts';
import { notifyUsers, threadUrl } from './notify.ts';
import { partsFallback, readParts, type Part } from './parts.ts';
import { registerSweep } from './scheduler.ts';

// Polls on threads, comments and messages. A poll is created in the same write as its post, which
// carries a { type: 'poll' } part pointing at it. People vote until it closes: at its closing time
// (the scheduler's sweep), when its creator or an admin closes it, or when its thread is closed.
// Anonymous polls keep who voted (to change a vote and stop double votes) but never return it.

export { MAX_CLOSE_AHEAD_SEC, MAX_OPTIONS, MIN_OPTIONS, pollInputSchema, type PollInput } from './poll-input.ts';
export const MIN_CLOSE_LEAD_SEC = 5 * 60;
export const SWEEP_BATCH = 50;

export type PollTarget = 'thread' | 'comment' | 'message';

export type NewPoll = {
  question: string;
  options: string[];
  multiple: boolean;
  anonymous: boolean;
  addToSummary: boolean;
  closesAt: number | null;
};

function fieldError(pointer: string, detail: string, code = 'invalid') {
  return problem('validation', {
    detail,
    errors: [{ pointer, detail, code }],
    legacy: { status: 400, code: 'validation_error', message: detail },
  });
}

// The poll as it will be stored, with its closing time fixed. `strict` is for a person posting now:
// the time must be at least five minutes ahead. A scheduled post was checked when it was scheduled.
export function preparePoll(input: PollInput, kind: PollTarget, opts: { at?: number; strict?: boolean } = {}): NewPoll {
  const at = opts.at ?? now();
  if (input.closesAt != null && input.closesIn != null) throw fieldError('/poll/closesIn', 'Give closesAt or closesIn, not both.');
  const closesAt = input.closesIn != null ? at + input.closesIn : input.closesAt ?? null;
  if (opts.strict !== false && closesAt != null) {
    if (closesAt < at + MIN_CLOSE_LEAD_SEC) throw fieldError('/poll/closesAt', 'Pick a closing time at least 5 minutes from now.', 'closes_too_soon');
    if (closesAt > at + MAX_CLOSE_AHEAD_SEC) throw fieldError('/poll/closesAt', 'Pick a closing time within a year.', 'closes_too_far');
  }
  return {
    question: input.question,
    options: input.options,
    multiple: !!input.multiple,
    anonymous: !!input.anonymous,
    // A conversation has no summary to add the result to.
    addToSummary: kind !== 'message' && input.addToSummary !== false,
    closesAt,
  };
}

// What a scheduled post's poll must satisfy when it's scheduled: its closing time is checked
// against the send time.
export function checkScheduledPoll(input: PollInput, kind: PollTarget, sendAt: number): void {
  preparePoll(input, kind, { at: sendAt });
}

export const pollPart = (poll: NewPoll, pollId: number): Extract<Part, { type: 'poll' }> => ({ type: 'poll', pollId, question: poll.question, options: poll.options });

export const pollFallback = (poll: Pick<NewPoll, 'question' | 'options'>) => partsFallback([{ type: 'poll', pollId: 1, question: poll.question, options: poll.options }]);

type PollPart = Extract<Part, { type: 'poll' }>;

// A post's content always ends with its poll as text, for everything that reads only the content.
const withPollBelow = (text: string, poll: Pick<NewPoll, 'question' | 'options'>) => [text.trim(), pollFallback(poll)].filter(Boolean).join('\n\n');

// The parts a post with a poll stores: its words go into the poll part (see parts.ts). Cards and
// buttons stay parts of their own, before the poll.
function withPollPart(before: Part[], poll: PollPart): Part[] {
  const { text: _old, ...bare } = poll;
  if (before.some((p) => p.type !== 'text')) return [...before, bare];
  const text = partsFallback(before);
  return [text ? { ...bare, text } : bare];
}

// A line of the poll's text as it reads, whatever its bullet, spacing or links became on the way.
const pollLine = (line: string) => plainText(line).replaceAll('@', '');

// Content without the poll's text: a "Poll:" line with this poll's question, or with a list under it
// that has at least half its options (someone changed the wording). The list goes with the line.
export function stripPollText(content: string, poll: Pick<NewPoll, 'question' | 'options'>): string {
  const [question, ...options] = pollFallback(poll).split('\n').map(pollLine);
  const lines = content.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*Poll:/.test(lines[i]!)) {
      let end = i + 1;
      let found = 0;
      for (let j = end; j < lines.length; j++) {
        if (!lines[j]!.trim()) continue;
        const option = /^\s*[-*+]\s/.test(lines[j]!) && options.includes(pollLine(lines[j]!));
        if (!option && !(j === end && /^\s*[-*+]\s/.test(lines[j]!))) break;
        if (option) found++;
        end = j + 1;
      }
      if (pollLine(lines[i]!) === question || found * 2 >= options.length) {
        i = end - 1;
        continue;
      }
    }
    kept.push(lines[i]!);
  }
  return kept.length === lines.length ? content : kept.join('\n').trim();
}

// The content a post with a poll stores, and the parts that come before the poll, whose id isn't
// known yet.
export function withPollText(resolved: { content: string; parts: string | null }, given: string, poll: NewPoll) {
  const before: Part[] = readParts(resolved.parts) ?? (given.trim() ? [{ type: 'text', markdown: given }] : []);
  return { content: withPollBelow(resolved.content, poll), before };
}

// Inside the post's transaction, once the post's id is known. Returns the parts JSON to store.
export function insertPoll(db: DB, p: {
  workspaceId: number; targetType: PollTarget; targetId: number; threadId: number | null; conversationId: number | null; creator: number;
  poll: NewPoll; before: Part[];
}): string {
  const at = now();
  const id = Number(run(db,
    `INSERT INTO polls (workspace_id, target_type, target_id, thread_id, conversation_id, creator, question, multiple, anonymous, add_to_summary, closes_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    p.workspaceId, p.targetType, p.targetId, p.threadId, p.conversationId, p.creator, p.poll.question, p.poll.multiple ? 1 : 0,
    p.poll.anonymous ? 1 : 0, p.poll.addToSummary ? 1 : 0, p.poll.closesAt, at).lastInsertRowid);
  p.poll.options.forEach((label, i) => run(db, 'INSERT INTO poll_options (poll_id, position, label) VALUES (?, ?, ?)', id, i, label));
  return JSON.stringify(withPollPart(p.before, pollPart(p.poll, id)));
}

// An edit never changes or drops a post's poll. Given the stored parts and what the edit asks
// for, returns the content and parts to store, or null when the post has no poll.
export function keepPollOnEdit(storedParts: string | null | undefined, edit: { content?: string; parts?: Part[] }): { content?: string; parts: string } | null {
  const stored = readParts(storedParts);
  const poll = stored?.find((p): p is PollPart => p.type === 'poll');
  if (!stored || !poll) return null;
  // Whoever edits the content sees the poll's text in it; only the words around it are theirs to change.
  const text = stripPollText(edit.content ?? '', poll);
  if (edit.parts) {
    const rest = edit.parts.filter((p) => p.type !== 'poll');
    return { content: withPollBelow(text.trim() ? text : partsFallback(rest), poll), parts: JSON.stringify(withPollPart(rest, poll)) };
  }
  if (edit.content === undefined) return { parts: JSON.stringify(stored) };
  const before: Part[] = poll.text ? [{ type: 'text', markdown: poll.text }] : stored.filter((p) => p.type !== 'poll');
  if (text.trim() === partsFallback(before)) return { content: withPollBelow(text, poll), parts: JSON.stringify(stored) };
  const others = before.filter((p) => p.type !== 'text');
  const parts = withPollPart([...(text.trim() ? [{ type: 'text' as const, markdown: text }] : []), ...others], poll);
  return { content: withPollBelow(text.trim() ? text : partsFallback(others), poll), parts: JSON.stringify(parts) };
}

// Edits must not send a poll part (authorParts refuses one); the stored poll is added back.
export const withoutPollParts = (parts: Part[] | undefined) => parts?.filter((p) => p.type !== 'poll');

export const getPoll = (db: DB, id: number) => one<PollRow>(db, 'SELECT * FROM polls WHERE id = ?', id);

type OptionRow = { id: number; label: string; position: number };

export function isOpen(poll: Pick<PollRow, 'closed_at' | 'closes_at'>, at = now()): boolean {
  return poll.closed_at == null && (poll.closes_at == null || poll.closes_at > at);
}

// The people who can see the post: they count in "n of m voted". Bots and agents don't.
export function eligibleUserIds(db: DB, poll: Pick<PollRow, 'thread_id' | 'conversation_id'>): number[] {
  const ids = poll.conversation_id != null ? visibleUserIdsForConversation(db, poll.conversation_id)
    : poll.thread_id != null ? visibleUserIdsForThread(db, poll.thread_id) : [];
  if (!ids.length) return [];
  return all<{ id: number }>(db, "SELECT id FROM users WHERE kind = 'human' AND id IN (SELECT value FROM json_each(?)) ORDER BY id", JSON.stringify(ids)).map((r) => r.id);
}

export type PollResult = { options: (OptionRow & { count: number; voterIds: number[] })[]; voters: number; winners: number[] };

export function pollResult(db: DB, poll: Pick<PollRow, 'id'>): PollResult {
  const options = all<OptionRow>(db, 'SELECT id, label, position FROM poll_options WHERE poll_id = ? ORDER BY position, id', poll.id);
  const votes = all<{ option_id: number; user_id: number }>(db, 'SELECT option_id, user_id FROM poll_votes WHERE poll_id = ? ORDER BY created_at, user_id', poll.id);
  const byOption = new Map<number, number[]>();
  for (const v of votes) (byOption.get(v.option_id) ?? byOption.set(v.option_id, []).get(v.option_id)!).push(v.user_id);
  const out = options.map((o) => ({ ...o, count: byOption.get(o.id)?.length ?? 0, voterIds: byOption.get(o.id) ?? [] }));
  const top = Math.max(0, ...out.map((o) => o.count));
  return { options: out, voters: new Set(votes.map((v) => v.user_id)).size, winners: top > 0 ? out.filter((o) => o.count === top).map((o) => o.id) : [] };
}

export function myOptionIds(db: DB, pollId: number, userId: number): number[] {
  return all<{ option_id: number }>(db, 'SELECT option_id FROM poll_votes WHERE poll_id = ? AND user_id = ? ORDER BY option_id', pollId, userId).map((r) => r.option_id);
}

// The poll as every client reads it. viewerId null is the shared copy sent to everyone looking
// at the post: it has no myOptionIds. Voter ids are never included for an anonymous poll.
export function pollJson(db: DB, poll: PollRow, viewerId: number | null) {
  const result = pollResult(db, poll);
  const closed = !isOpen(poll);
  return {
    object: 'poll' as const,
    id: poll.id,
    workspaceId: poll.workspace_id,
    targetType: poll.target_type,
    targetId: poll.target_id,
    threadId: poll.thread_id,
    conversationId: poll.conversation_id,
    creator: poll.creator,
    question: poll.question,
    multiple: !!poll.multiple,
    anonymous: !!poll.anonymous,
    addToSummary: !!poll.add_to_summary,
    closesAt: poll.closes_at,
    closedAt: poll.closed_at ?? (closed ? poll.closes_at : null),
    closed,
    options: result.options.map((o) => ({ id: o.id, label: o.label, count: o.count, ...(poll.anonymous ? {} : { voterIds: o.voterIds }) })),
    voters: result.voters,
    eligible: eligibleUserIds(db, poll).length,
    ...(viewerId != null ? { myOptionIds: myOptionIds(db, poll.id, viewerId) } : {}),
    winners: closed ? result.winners : [],
  };
}

export type PollJson = ReturnType<typeof pollJson>;

// Live updates: the shared copy to everyone who can see the post, and each named person's own
// copy (with their choices) to them alone. Ids of the place ride along so event streams can scope it.
export function publishPoll(deps: Pick<Deps, 'db' | 'events'>, poll: PollRow, personal: number[] = []): void {
  const { db, events } = deps;
  const shared = pollJson(db, poll, null);
  if (poll.thread_id != null) events.toThread(poll.thread_id, 'poll.updated', shared);
  else if (poll.conversation_id != null) events.toConversation(poll.conversation_id, 'poll.updated', shared);
  for (const uid of new Set(personal)) events.toUsers([uid], 'poll.updated', poll.workspace_id, pollJson(db, poll, uid));
}

// Replaces a person's votes. One choice takes 0 or 1 option; several takes any of them.
export function setVotes(db: DB, poll: PollRow, userId: number, optionIds: number[]): void {
  const ids = [...new Set(optionIds)];
  const known = new Set(all<{ id: number }>(db, 'SELECT id FROM poll_options WHERE poll_id = ?', poll.id).map((r) => r.id));
  if (ids.some((id) => !known.has(id))) throw fieldError('/optionIds', 'Pick options from this poll.', 'unknown_option');
  if (!poll.multiple && ids.length > 1) throw fieldError('/optionIds', 'This poll takes one choice.', 'one_choice');
  tx(db, () => {
    const at = now();
    run(db, `DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ? AND option_id NOT IN (SELECT value FROM json_each(?))`, poll.id, userId, JSON.stringify(ids));
    for (const id of ids) run(db, 'INSERT OR IGNORE INTO poll_votes (poll_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?)', poll.id, id, userId, at);
  });
}

// The winner as one line of words: "Tuesday", "Tuesday and Friday (tie)" or "No votes".
export function winnerText(result: PollResult): string {
  const names = result.options.filter((o) => result.winners.includes(o.id)).map((o) => o.label);
  if (!names.length) return 'No votes';
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)} (tie)`;
}

// The line added to a thread's summary: "Poll: Which day? Result: Tuesday (5 of 8 votes)."
export function summaryLine(db: DB, poll: PollRow): string {
  const result = pollResult(db, poll);
  const total = result.options.reduce((n, o) => n + o.count, 0);
  const q = poll.question.replace(/\s+/g, ' ').trim();
  const head = `Poll: ${q}${/[.?!]$/.test(q) ? '' : '.'} Result:`;
  if (!result.winners.length) return `${head} No votes.`;
  const top = result.options.find((o) => o.id === result.winners[0])!.count;
  const share = result.winners.length > 1 ? `${top} votes each, ${total} in all` : `${top} of ${total} votes`;
  return `${head} ${winnerText(result)} (${share}).`;
}

// The data line the summary model reads: "Poll: Which day? Results: Tuesday 5, Friday 2."
export function transcriptLine(db: DB, poll: PollRow): string {
  const result = pollResult(db, poll);
  return `Poll: ${poll.question} Results: ${result.options.map((o) => `${o.label} ${o.count}`).join(', ')}.`;
}

// The polls in a thread (its opening post and its comments) that go into its summary.
export function summaryPolls(db: DB, threadId: number): PollRow[] {
  return all<PollRow>(db,
    `SELECT p.* FROM polls p WHERE p.thread_id = ? AND p.add_to_summary = 1 AND p.target_type IN ('thread', 'comment')
       AND (p.target_type = 'thread' OR EXISTS (SELECT 1 FROM comments c WHERE c.id = p.target_id AND c.deleted = 0))
     ORDER BY p.created_at, p.id`, threadId);
}

function notifyClosed(deps: Deps, poll: PollRow): void {
  const { db, config } = deps;
  const result = pollResult(db, poll);
  const won = result.winners.length === 0 ? 'No one voted.' : result.winners.length > 1 ? `${winnerText(result).replace(/ \(tie\)$/, '')} tied.` : `${winnerText(result)} won.`;
  const body = `Your poll closed: ${poll.question}. ${won}`;
  let url = `${config.publicUrl}/w/${poll.workspace_id}`;
  let place: { threadId?: number; conversationId?: number } = {};
  if (poll.thread_id != null) {
    const t = one<{ id: number; workspace_id: number; channel_id: number }>(db, 'SELECT id, workspace_id, channel_id FROM threads WHERE id = ?', poll.thread_id);
    if (t) url = threadUrl(config, t, poll.target_type === 'comment' ? poll.target_id : undefined);
    place = { threadId: poll.thread_id };
  } else if (poll.conversation_id != null) {
    url = `${config.publicUrl}/w/${poll.workspace_id}/msg/${poll.conversation_id}#m${poll.target_id}`;
    place = { conversationId: poll.conversation_id };
  }
  void notifyUsers(deps, {
    workspaceId: poll.workspace_id, userIds: [poll.creator], kind: poll.conversation_id != null ? 'message' : 'thread',
    title: 'Poll closed', body, url, ...place, targetType: poll.target_type, targetId: poll.target_id,
  }).catch(() => {});
}

// Closes a poll once. Returns the closed row, or null when it was closed already. The creator is
// told unless they closed it themselves.
export function closePoll(deps: Deps, pollId: number, by: number | null, at = now()): PollRow | null {
  const { db } = deps;
  const changed = Number(run(db, 'UPDATE polls SET closed_at = ?, closed_by = ? WHERE id = ? AND closed_at IS NULL', at, by, pollId).changes);
  const poll = getPoll(db, pollId);
  if (!changed || !poll) return null;
  publishPoll(deps, poll);
  if (by !== poll.creator) notifyClosed(deps, poll);
  return poll;
}

// Closing a thread closes the polls whose result goes into its summary, so the summary and the
// cards agree. Runs inside the close's transaction.
export function closeThreadPolls(deps: Deps, threadId: number, by: number): PollRow[] {
  return summaryPolls(deps.db, threadId).filter((p) => p.closed_at == null).flatMap((p) => closePoll(deps, p.id, by) ?? []);
}

// A deleted post takes its poll and votes with it.
export function deletePollsFor(db: DB, targetType: PollTarget, targetId: number): void {
  run(db, 'DELETE FROM polls WHERE target_type = ? AND target_id = ?', targetType, targetId);
}

export function deleteThreadPolls(db: DB, threadId: number): void {
  run(db, 'DELETE FROM polls WHERE thread_id = ?', threadId);
}

// The sweep: polls whose time came close, a batch at a time, and polls whose post was deleted
// some other way (a bulk delete, a sync) go.
export function sweepPolls(deps: Deps, at = now()): number {
  const { db } = deps;
  run(db, `DELETE FROM polls WHERE id IN (SELECT p.id FROM polls p WHERE
      (p.target_type = 'thread' AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = p.target_id AND t.deleted = 0))
   OR (p.target_type = 'comment' AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.id = p.target_id AND c.deleted = 0))
   OR (p.target_type = 'message' AND NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = p.target_id AND m.deleted = 0))
   LIMIT ?)`, SWEEP_BATCH);
  const due = all<{ id: number; closes_at: number }>(db,
    'SELECT id, closes_at FROM polls WHERE closed_at IS NULL AND closes_at IS NOT NULL AND closes_at <= ? ORDER BY closes_at, id LIMIT ?', at, SWEEP_BATCH);
  let closed = 0;
  for (const p of due) {
    if (!db.isOpen) break;
    if (tx(db, () => closePoll(deps, p.id, null, p.closes_at))) closed++;
  }
  return closed;
}

// The event log replays poll events with the poll as the reader sees it now, if they still can.
export function installPolls(db: DB): void {
  eventLogFor(db).addProjector('poll', (row, viewer) => {
    const p = row.object_id == null ? undefined : getPoll(db, row.object_id);
    if (!p || !eligibleOrMember(db, p, viewer.userId)) return undefined;
    return pollJson(db, p, viewer.userId);
  });
}

function eligibleOrMember(db: DB, poll: PollRow, userId: number): boolean {
  const ids = poll.conversation_id != null ? visibleUserIdsForConversation(db, poll.conversation_id)
    : poll.thread_id != null ? visibleUserIdsForThread(db, poll.thread_id) : [];
  return ids.includes(userId);
}

// For the export and anything else that lists a person's polls: the poll part of stored parts.
export function pollIdOf(parts: string | null | undefined): number | null {
  const p = readParts(parts)?.find((x) => x.type === 'poll') as { pollId?: number } | undefined;
  return p?.pollId ?? null;
}

export const storedPoll = (raw: string | null | undefined) => (raw ? jsonParse<PollInput | null>(raw, null) : null);

registerSweep('polls', (deps, at) => sweepPolls(deps, at));
