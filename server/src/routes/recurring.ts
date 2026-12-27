import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, jsonParse, now, one, run } from '../db/db.ts';
import type { ChannelRow, RecurringThreadRow, ThreadTemplateRow } from '../db/rows.ts';
import { forbidden, notFound } from '../errors.ts';
import { isAdmin, requireChannel, requireRole } from '../permissions.ts';
import { queuedWith } from '../services/agents.ts';
import { authorStamp } from '../services/conversations.ts';
import { fillDate, nextOccurrence, normalizeRule, ruleProblem, ruleSchema, type Rule } from '../services/recurrence.ts';
import {
  checkRun,
  emitRecurring,
  emitRecurringDeleted,
  emitTemplate,
  emitTemplateDeleted,
  getRecurring,
  getTemplate,
  MAX_RECURRING_PER_CHANNEL,
  MAX_TEMPLATES_PER_CHANNEL,
  PauseFailure,
  pauseReasonText,
  recordRun,
  recurringJson,
  templateJson,
} from '../services/recurring-threads.ts';
import { assertWorkspaceMembers, userIdsSchema } from './groups.ts';
import { channelTarget, checkGroups, createThreadRecord, getThread, idParams, storedAudience, threadObject } from './threads.ts';

// Thread templates and recurring threads (API: templates, recurring-threads). Both belong to a
// channel. Anyone who can see the channel lists and uses its templates; people who aren't guests
// create them; their creator or a workspace admin changes or deletes one. A recurring thread posts
// as the person who set it up; they or a workspace admin retime, pause, resume, post now or stop it, and only they change what
// it says and who it notifies.

type Ctx = HandlerContext<any, any, any>;

export const MIN_LEAD_SEC = 30;
export const MAX_AHEAD_SEC = 366 * 86400;

const audienceSchema = z.enum(['participants', 'channel', 'thread']);
const nameSchema = z.string().trim().min(1).max(60);
const groupsSchema = z.array(z.number().int().positive()).max(500);

const templateBody = () => z.object({
  name: nameSchema,
  title: z.string().trim().max(300).default(''),
  content: z.string().max(100_000).default(''),
  recipients: userIdsSchema.optional(),
  groups: groupsSchema.optional(),
  notifyAudience: audienceSchema.optional(),
});

const templatePatch = () => z.object({
  name: nameSchema.optional(),
  title: z.string().trim().max(300).optional(),
  content: z.string().max(100_000).optional(),
  recipients: userIdsSchema.nullable().optional(),
  groups: groupsSchema.nullable().optional(),
  notifyAudience: audienceSchema.nullable().optional(),
});

const recurringBody = () => z.object({
  title: z.string().trim().min(1).max(300),
  content: z.string().max(100_000).default(''),
  recipients: userIdsSchema.optional(),
  groups: groupsSchema.optional(),
  notifyAudience: audienceSchema.optional(),
  rule: ruleSchema(),
  startsAt: z.number().int().positive(),
  timezone: z.string().min(1).max(64).optional(),
  templateId: z.number().int().positive().optional(),
});

const recurringPatch = () => z.object({
  title: z.string().trim().min(1).max(300).optional(),
  content: z.string().max(100_000).optional(),
  recipients: userIdsSchema.nullable().optional(),
  groups: groupsSchema.nullable().optional(),
  notifyAudience: audienceSchema.nullable().optional(),
  rule: ruleSchema().optional(),
  startsAt: z.number().int().positive().optional(),
  timezone: z.string().min(1).max(64).optional(),
  paused: z.boolean().optional(),
});

export const templateSchema = () => z.object({
  object: z.literal('thread_template'),
  id: z.number().int(),
  workspaceId: z.number().int(),
  channelId: z.number().int(),
  name: z.string(),
  title: z.string(),
  content: z.string(),
  recipients: z.array(z.number().int()).nullable(),
  groups: z.array(z.number().int()).nullable(),
  notifyAudience: audienceSchema.nullable(),
  createdBy: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export const recurringSchema = () => z.object({
  object: z.literal('recurring_thread'),
  id: z.number().int(),
  workspaceId: z.number().int(),
  channelId: z.number().int(),
  templateId: z.number().int().nullable(),
  authorId: z.number().int(),
  title: z.string(),
  content: z.string(),
  recipients: z.array(z.number().int()).nullable(),
  groups: z.array(z.number().int()).nullable(),
  notifyAudience: audienceSchema.nullable(),
  rule: z.looseObject({ freq: z.enum(['weekly', 'monthly']), interval: z.number().int(), time: z.string() }),
  timezone: z.string(),
  startsAt: z.number().int(),
  nextAt: z.number().int().nullable(),
  paused: z.boolean(),
  pausedReason: z.enum(['manual', 'not_member', 'archived', 'read_only', 'author_removed', 'agent_paused', 'credential_revoked']).nullable(),
  lastPostedAt: z.number().int().nullable(),
  lastThreadId: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

function fieldError(pointer: string, detail: string, code = 'invalid') {
  return problem('validation', {
    detail: '1 field failed validation',
    errors: [{ pointer, detail, code }],
    legacy: { status: 400, code: 'validation_error', message: detail },
  });
}

const json = (v: unknown) => (v == null ? null : JSON.stringify(v));

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function checkRule(rule: Rule): Rule {
  const bad = ruleProblem(rule);
  if (bad) throw fieldError(bad.pointer, bad.detail, 'invalid_rule');
  return normalizeRule(rule);
}

function checkStart(startsAt: number, at = now()) {
  if (startsAt < at + MIN_LEAD_SEC) throw fieldError('/startsAt', 'Pick a start time in the future.', 'starts_at_past');
  if (startsAt > at + MAX_AHEAD_SEC) throw fieldError('/startsAt', 'Pick a start time within a year.', 'starts_at_too_far');
}

function checkPeople(ctx: Ctx, workspaceId: number, b: { recipients?: number[] | null; groups?: number[] | null }) {
  if (b.recipients?.length) assertWorkspaceMembers(ctx.deps.db, workspaceId, b.recipients);
  if (b.groups?.length) checkGroups(ctx.deps.db, workspaceId, b.groups);
}

// The channel, which the caller must see. `create` adds: not a guest, channel not archived.
function channelFor(ctx: Ctx, channelId: number, create = false): ChannelRow {
  const { db } = ctx.deps;
  const channel = requireChannel(db, ctx.user!.id, channelId);
  ctx.authorize({ type: 'channel', id: channel.id, workspaceId: channel.workspace_id, channelId: channel.id });
  if (create) {
    requireRole(db, channel.workspace_id, ctx.user!.id, 'USER');
    if (channel.archived) throw forbidden('This channel is archived');
  }
  return channel;
}

// A template the caller can see; `change` adds: they made it or are an admin.
function templateFor(ctx: Ctx, id: number, change = false): { row: ThreadTemplateRow; channel: ChannelRow } {
  const { db } = ctx.deps;
  const row = getTemplate(db, id);
  if (!row) throw notFound();
  const channel = channelFor(ctx, row.channel_id);
  if (change && row.created_by !== ctx.user!.id && !isAdmin(db, row.workspace_id, ctx.user!.id)) {
    throw forbidden('Only the person who made this template or an admin can change it');
  }
  return { row, channel };
}

// A recurring thread in a channel the caller can see, and isn't a guest in; `change` adds: they
// set it up or are an admin.
function recurringFor(ctx: Ctx, id: number, change = false): { row: RecurringThreadRow; channel: ChannelRow } {
  const { db } = ctx.deps;
  const row = getRecurring(db, id);
  if (!row) throw notFound();
  const channel = channelFor(ctx, row.channel_id);
  requireRole(db, row.workspace_id, ctx.user!.id, 'USER');
  if (change && row.author_id !== ctx.user!.id && !isAdmin(db, row.workspace_id, ctx.user!.id)) {
    throw forbidden('Only the person who set this up or an admin can change it');
  }
  return { row, channel };
}

const nameTaken = (db: Ctx['deps']['db'], channelId: number, name: string, except = 0) =>
  !!one(db, 'SELECT 1 FROM thread_templates WHERE channel_id = ? AND name = ? COLLATE NOCASE AND id != ?', channelId, name, except);
const takenProblem = () => problem('conflict', { code: 'template_name_taken', detail: 'This channel already has a template with that name' });

// Whether an edit changes what gets posted under the author's name, or who it reaches. An admin may
// pause, resume, stop and retime someone else's, never put words in their mouth.
const changesPost = (cur: RecurringThreadRow, b: z.infer<ReturnType<typeof recurringPatch>>) =>
  (b.title !== undefined && b.title !== cur.title) || (b.content !== undefined && b.content !== cur.content)
  || (b.recipients !== undefined && json(b.recipients) !== cur.recipients) || (b.groups !== undefined && json(b.groups) !== cur.groups)
  || (b.notifyAudience !== undefined && b.notifyAudience !== cur.notify_audience);

// The key an agent's recurring thread runs on once this call is done: the one it's calling with, or
// none in particular when an admin resumes or posts it, which only needs the agent to have a key left.
const keyNow = (ctx: Ctx, row: RecurringThreadRow) => (row.author_id === ctx.user!.id ? queuedWith(ctx.user!, ctx.credential) : null);

const cannotPost = (reason: PauseFailure['reason']) =>
  problem('conflict', { code: 'cannot_post', detail: `It can't post: ${pauseReasonText(reason)}.`, extra: { reason } });

let operations: RouteEntry[] | undefined;

export default function recurringOperations(): RouteEntry[] {
  return (operations ??= build());
}

function build(): RouteEntry[] {
  const template = templateSchema();
  const recurring = recurringSchema();
  const list = <T extends z.ZodType>(item: T) => z.object({ object: z.literal('list'), data: z.array(item) });

  const listTemplates = defineRoute({
    operationId: 'listThreadTemplates',
    method: 'GET',
    path: '/channels/:id/templates',
    summary: "List a channel's thread templates, by name",
    tags: ['templates'],
    scopes: ['threads:read'],
    mcp: true,
    params: idParams(),
    responses: { 200: list(template) },
    problems: ['not-found'],
    handler: (ctx) => {
      const channel = channelFor(ctx, ctx.input.params.id);
      const rows = all<ThreadTemplateRow>(ctx.deps.db, 'SELECT * FROM thread_templates WHERE channel_id = ? ORDER BY name COLLATE NOCASE, id', channel.id);
      return { body: { object: 'list' as const, data: rows.map(templateJson) } };
    },
  });

  const createTemplate = defineRoute({
    operationId: 'createThreadTemplate',
    method: 'POST',
    path: '/channels/:id/templates',
    summary: 'Save a thread template in a channel',
    tags: ['templates'],
    scopes: ['threads:write'],
    idempotent: true,
    params: idParams(),
    body: templateBody(),
    responses: { 201: template },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const channel = channelFor(ctx, input.params.id, true);
      checkPeople(ctx, channel.workspace_id, b);
      const row = ctx.mutate(channelTarget(channel), () => {
        const count = one<{ n: number }>(db, 'SELECT count(*) AS n FROM thread_templates WHERE channel_id = ?', channel.id)!.n;
        if (count >= MAX_TEMPLATES_PER_CHANNEL) {
          throw problem('conflict', { code: 'too_many_templates', detail: `A channel can have up to ${MAX_TEMPLATES_PER_CHANNEL} templates` });
        }
        if (nameTaken(db, channel.id, b.name)) throw takenProblem();
        const at = now();
        const id = Number(run(db,
          `INSERT INTO thread_templates (workspace_id, channel_id, name, title, content, recipients, groups, notify_audience, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          channel.workspace_id, channel.id, b.name, b.title, b.content, json(b.recipients), json(b.groups), b.notifyAudience ?? null, ctx.user!.id, at, at).lastInsertRowid);
        noteAudit(ctx.requestId, { targetType: 'thread_template', targetId: id });
        const row = getTemplate(db, id)!;
        emitTemplate(deps, row);
        return row;
      });
      return { status: 201, body: templateJson(row) };
    },
  });

  const updateTemplate = defineRoute({
    operationId: 'updateThreadTemplate',
    method: 'PATCH',
    path: '/templates/:id',
    summary: "Change a thread template's name, text or notify choice",
    tags: ['templates'],
    scopes: ['threads:write'],
    params: idParams(),
    body: templatePatch(),
    responses: { 200: template },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const { row: cur, channel } = templateFor(ctx, input.params.id, true);
      checkPeople(ctx, cur.workspace_id, b);
      const row = ctx.mutate(channelTarget(channel), () => {
        const name = b.name ?? cur.name;
        if (nameTaken(db, cur.channel_id, name, cur.id)) throw takenProblem();
        run(db, 'UPDATE thread_templates SET name = ?, title = ?, content = ?, recipients = ?, groups = ?, notify_audience = ?, updated_at = ? WHERE id = ?',
          name, b.title ?? cur.title, b.content ?? cur.content,
          b.recipients === undefined ? cur.recipients : json(b.recipients), b.groups === undefined ? cur.groups : json(b.groups),
          b.notifyAudience === undefined ? cur.notify_audience : b.notifyAudience, now(), cur.id);
        noteAudit(ctx.requestId, { targetType: 'thread_template', targetId: cur.id });
        const row = getTemplate(db, cur.id)!;
        emitTemplate(deps, row);
        return row;
      });
      return { body: templateJson(row) };
    },
  });

  const deleteTemplate = defineRoute({
    operationId: 'deleteThreadTemplate',
    method: 'DELETE',
    path: '/templates/:id',
    summary: 'Delete a thread template. Recurring threads made from it keep their own copy',
    tags: ['templates'],
    scopes: ['threads:write'],
    params: idParams(),
    responses: { 200: z.object({ ok: z.literal(true) }) },
    problems: ['not-found', 'forbidden'],
    handler: (ctx) => {
      const { deps } = ctx;
      const { row, channel } = templateFor(ctx, ctx.input.params.id, true);
      ctx.mutate(channelTarget(channel), () => {
        run(deps.db, 'DELETE FROM thread_templates WHERE id = ?', row.id);
        noteAudit(ctx.requestId, { targetType: 'thread_template', targetId: row.id });
        emitTemplateDeleted(deps, row);
      });
      return { body: { ok: true as const } };
    },
  });

  const postFromTemplate = defineRoute({
    operationId: 'postThreadFromTemplate',
    method: 'POST',
    path: '/templates/:id/threads',
    summary: 'Start a thread from a template now, with {date} as today',
    tags: ['templates'],
    scopes: ['threads:write'],
    idempotent: true,
    mcp: true,
    params: idParams(),
    responses: { 201: z.looseObject({ object: z.literal('thread') }) },
    problems: ['validation', 'not-found', 'forbidden'],
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const { row, channel } = templateFor(ctx, ctx.input.params.id);
      const user = ctx.user!;
      const at = now();
      const fill = (text: string) => fillDate(text, at, user.lang, user.timezone);
      const title = fill(row.title).trim().slice(0, 300);
      if (!title) throw fieldError('/title', 'This template has no title to start a thread with.', 'required');
      const thread = ctx.mutate(channelTarget(channel), () => {
        const current = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', channel.id)!;
        if (current.archived) throw forbidden('This channel is archived');
        const t = createThreadRecord(deps, {
          channel: current, title, content: fill(row.content),
          ...storedAudience(db, row.workspace_id, row),
          notifyAudience: (row.notify_audience ?? undefined) as 'participants' | 'channel' | 'thread' | undefined,
          creatorId: user.id, creatorName: user.name, stamp: authorStamp(user, ctx.credential),
        });
        noteAudit(ctx.requestId, { targetType: 'thread', targetId: t.id });
        return t;
      });
      return { status: 201, body: threadObject(db, getThread(db, thread.id)!, user.id) };
    },
  });

  const listRecurring = defineRoute({
    operationId: 'listRecurringThreads',
    method: 'GET',
    path: '/channels/:id/recurring-threads',
    summary: "List a channel's recurring threads, next to run first, paused last",
    tags: ['recurring-threads'],
    scopes: ['threads:read'],
    params: idParams(),
    responses: { 200: list(recurring) },
    problems: ['not-found', 'forbidden'],
    handler: (ctx) => {
      const channel = channelFor(ctx, ctx.input.params.id);
      requireRole(ctx.deps.db, channel.workspace_id, ctx.user!.id, 'USER');
      const rows = all<RecurringThreadRow>(ctx.deps.db,
        'SELECT * FROM recurring_threads WHERE channel_id = ? ORDER BY next_at IS NULL, next_at, id', channel.id);
      return { body: { object: 'list' as const, data: rows.map(recurringJson) } };
    },
  });

  const createRecurring = defineRoute({
    operationId: 'createRecurringThread',
    method: 'POST',
    path: '/channels/:id/recurring-threads',
    summary: 'Set up a thread that posts on a schedule, as you',
    tags: ['recurring-threads'],
    scopes: ['threads:write'],
    idempotent: true,
    params: idParams(),
    body: recurringBody(),
    responses: { 201: recurring },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const user = ctx.user!;
      const channel = channelFor(ctx, input.params.id, true);
      const rule = checkRule(b.rule);
      checkStart(b.startsAt);
      const timezone = b.timezone ?? user.timezone ?? 'UTC';
      if (!validZone(timezone)) throw fieldError('/timezone', 'Unknown time zone.');
      checkPeople(ctx, channel.workspace_id, b);
      const templateId = b.templateId != null && getTemplate(db, b.templateId)?.channel_id === channel.id ? b.templateId : null;
      const first = nextOccurrence(rule, timezone, b.startsAt, b.startsAt - 1);
      const stamp = authorStamp(user, ctx.credential);
      const row = ctx.mutate(channelTarget(channel), () => {
        const count = one<{ n: number }>(db, 'SELECT count(*) AS n FROM recurring_threads WHERE channel_id = ?', channel.id)!.n;
        if (count >= MAX_RECURRING_PER_CHANNEL) {
          throw problem('conflict', { code: 'too_many_recurring', detail: `A channel can have up to ${MAX_RECURRING_PER_CHANNEL} recurring threads` });
        }
        const at = now();
        const id = Number(run(db,
          `INSERT INTO recurring_threads (workspace_id, channel_id, template_id, author_id, title, content, recipients, groups, notify_audience, rule, timezone,
             starts_at, next_at, ai, via_client_id, credential_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          channel.workspace_id, channel.id, templateId, user.id, b.title, b.content, json(b.recipients), json(b.groups), b.notifyAudience ?? null,
          JSON.stringify(rule), timezone, first, first, stamp.ai ? 1 : 0, stamp.viaClientId, queuedWith(user, ctx.credential), at, at).lastInsertRowid);
        noteAudit(ctx.requestId, { targetType: 'recurring_thread', targetId: id });
        const row = getRecurring(db, id)!;
        emitRecurring(deps, row);
        return row;
      });
      return { status: 201, body: recurringJson(row) };
    },
  });

  const updateRecurring = defineRoute({
    operationId: 'updateRecurringThread',
    method: 'PATCH',
    path: '/recurring-threads/:id',
    summary: 'Change, pause or resume a recurring thread',
    tags: ['recurring-threads'],
    scopes: ['threads:write'],
    params: idParams(),
    body: recurringPatch(),
    responses: { 200: recurring },
    problems: ['validation', 'not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps, input } = ctx;
      const { db } = deps;
      const b = input.body;
      const { row: cur, channel } = recurringFor(ctx, input.params.id, true);
      if (cur.author_id !== ctx.user!.id && changesPost(cur, b)) {
        throw forbidden('Only the person who set this up can change what it says or who it notifies');
      }
      const rule = b.rule ? checkRule(b.rule) : jsonParse<Rule>(cur.rule, null as never);
      const timezone = b.timezone ?? cur.timezone;
      if (!validZone(timezone)) throw fieldError('/timezone', 'Unknown time zone.');
      if (b.startsAt !== undefined) checkStart(b.startsAt);
      checkPeople(ctx, cur.workspace_id, b);
      const pausedNow = cur.next_at == null;
      const pause = b.paused ?? pausedNow;
      // Resuming checks it can post at all, so it doesn't pause again at its next run.
      if (pausedNow && !pause) {
        try {
          checkRun(deps, { ...cur, credential_id: keyNow(ctx, cur) });
        } catch (err) {
          if (err instanceof PauseFailure) throw cannotPost(err.reason);
          throw err;
        }
      }
      const rescheduled = b.rule !== undefined || b.startsAt !== undefined || b.timezone !== undefined;
      const at = now();
      let startsAt = cur.starts_at;
      if (b.startsAt !== undefined) startsAt = nextOccurrence(rule, timezone, b.startsAt, b.startsAt - 1);
      else if (rescheduled) startsAt = nextOccurrence(rule, timezone, Math.max(at + MIN_LEAD_SEC, cur.starts_at), Math.max(at, cur.starts_at - 1));
      const next = pause ? null : rescheduled || pausedNow ? nextOccurrence(rule, timezone, startsAt, at) : cur.next_at;
      const row = ctx.mutate(channelTarget(channel), () => {
        // An admin's edit keeps the author, and so their words (changesPost).
        run(db,
          `UPDATE recurring_threads SET title = ?, content = ?, recipients = ?, groups = ?, notify_audience = ?, rule = ?, timezone = ?, starts_at = ?,
             next_at = ?, retry_at = NULL, paused_reason = ?, credential_id = ?, updated_at = ? WHERE id = ?`,
          b.title ?? cur.title, b.content ?? cur.content,
          b.recipients === undefined ? cur.recipients : json(b.recipients), b.groups === undefined ? cur.groups : json(b.groups),
          b.notifyAudience === undefined ? cur.notify_audience : b.notifyAudience, JSON.stringify(rule), timezone, startsAt,
          next, pause ? (pausedNow && b.paused === undefined ? cur.paused_reason : 'manual') : null,
          cur.author_id === ctx.user!.id || (pausedNow && !pause) ? keyNow(ctx, cur) : cur.credential_id, at, cur.id);
        noteAudit(ctx.requestId, { targetType: 'recurring_thread', targetId: cur.id });
        const row = getRecurring(db, cur.id)!;
        emitRecurring(deps, row);
        return row;
      });
      return { body: recurringJson(row) };
    },
  });

  const postNow = defineRoute({
    operationId: 'postRecurringThreadNow',
    method: 'POST',
    path: '/recurring-threads/:id/post',
    summary: 'Post one now, without moving the schedule',
    tags: ['recurring-threads'],
    scopes: ['threads:write'],
    params: idParams(),
    responses: { 201: z.object({ object: z.literal('recurring_thread_posted'), id: z.number().int(), thread: z.looseObject({}) }) },
    problems: ['not-found', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const { row, channel } = recurringFor(ctx, ctx.input.params.id, true);
      let run_;
      try {
        run_ = checkRun(deps, { ...row, credential_id: keyNow(ctx, row) });
      } catch (err) {
        if (err instanceof PauseFailure) throw cannotPost(err.reason);
        throw err;
      }
      const thread = ctx.mutate(channelTarget(channel), () => {
        const t = recordRun(deps, row, run_.user, run_.channel, now());
        noteAudit(ctx.requestId, { targetType: 'thread', targetId: t.id });
        return t;
      });
      return { status: 201, body: { object: 'recurring_thread_posted' as const, id: row.id, thread: threadObject(db, getThread(db, thread.id)!, ctx.user!.id) } };
    },
  });

  const deleteRecurring = defineRoute({
    operationId: 'deleteRecurringThread',
    method: 'DELETE',
    path: '/recurring-threads/:id',
    summary: 'Stop a recurring thread. Threads it already posted stay',
    tags: ['recurring-threads'],
    scopes: ['threads:write'],
    params: idParams(),
    responses: { 200: z.object({ ok: z.literal(true) }) },
    problems: ['not-found', 'forbidden'],
    handler: (ctx) => {
      const { deps } = ctx;
      const { row, channel } = recurringFor(ctx, ctx.input.params.id, true);
      ctx.mutate(channelTarget(channel), () => {
        run(deps.db, 'DELETE FROM recurring_threads WHERE id = ?', row.id);
        noteAudit(ctx.requestId, { targetType: 'recurring_thread', targetId: row.id });
        emitRecurringDeleted(deps, row);
      });
      return { body: { ok: true as const } };
    },
  });

  return [listTemplates, createTemplate, updateTemplate, deleteTemplate, postFromTemplate, listRecurring, createRecurring, updateRecurring, postNow, deleteRecurring];
}