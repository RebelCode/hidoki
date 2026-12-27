import { z } from 'zod';
import { noteAudit, tagAuditPlan } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { actionSchema, runActions } from '../butler/actions.ts';
import { describeAction } from '../butler/describe.ts';
import { BUILT_IN_KEYS } from '../butler/hotkeys.ts';
import { all, now, one, run } from '../db/db.ts';
import { notFound } from '../errors.ts';
import { requireChannel, requireRole } from '../permissions.ts';
import { requireConversation } from '../services/conversations.ts';
import { butlerDispatch, personal } from './butler.ts';

// Custom shortcuts (BUTLER.md): a person's own keys bound to a built-in action, a place, or a
// routine of butler steps. A routine replays through the person's own credential without the model.

type Ctx = HandlerContext<any, any, any>;

const MAX_PER_PERSON = 100;
const KEY = '(?:Enter|Escape|Backspace|Delete|Tab|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1[0-2])|[^\\s\\p{C}])';
const CHORD = new RegExp(`^(?:Mod\\+)?(?:Alt\\+)?(?:Shift\\+)?${KEY}$`, 'u');

const keysSchema = z.string().max(40).refine((keys) => {
  const chords = keys.split(' ');
  return chords.length <= 3 && chords.every((c) => CHORD.test(c));
}, 'One to three chords separated by single spaces, each optional Mod+, Alt+, Shift+ then one key');

const PLACES = ['channel', 'conversation', 'inbox', 'done', 'saved', 'mentions', 'messages', 'search'] as const;
const actionTarget = z.strictObject({ action: z.string().regex(/^[a-zA-Z]{1,40}$/) });
const placeTarget = z.strictObject({
  place: z.enum(PLACES),
  id: z.number().int().positive().optional(),
  query: z.string().min(1).max(200).optional(),
}).superRefine((t, issue) => {
  const needsId = t.place === 'channel' || t.place === 'conversation';
  if (needsId && t.id === undefined) issue.addIssue({ code: 'custom', path: ['id'], message: `A ${t.place} needs an id` });
  if (!needsId && t.id !== undefined) issue.addIssue({ code: 'custom', path: ['id'], message: `A ${t.place} takes no id` });
  if (t.place !== 'search' && t.query !== undefined) issue.addIssue({ code: 'custom', path: ['query'], message: 'Only a search takes a query' });
});
const routineTarget = z.strictObject({
  steps: z.array(z.strictObject({ action: actionSchema, description: z.string().trim().min(1).max(200) })).min(1).max(50),
});
// A client may still send descriptions; the server writes its own from each action.
const routineInput = z.strictObject({
  steps: z.array(z.strictObject({ action: actionSchema, description: z.string().trim().min(1).max(200).optional() })).min(1).max(50),
});

const TARGETS = { action: actionTarget, place: placeTarget, routine: routineInput } as const;

const canonicalKeys = (keys: string) => keys.split(' ').map((chord) => {
  const key = chord.replace(/^(?:Mod\+)?(?:Alt\+)?(?:Shift\+)?/, '');
  return chord.slice(0, chord.length - key.length) + (key.length === 1 ? key.toLowerCase() : key);
}).join(' ');
// One binding is the other or starts it, as the web app's clash check reads it.
const overlaps = (a: string, b: string) => {
  const x = a.split(' ');
  const y = b.split(' ');
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).join(' ') === y.slice(0, n).join(' ');
};

function assertNotBuiltIn(kind: Kind, keys: string) {
  if (kind !== 'routine') return;
  const mine = canonicalKeys(keys);
  const builtIn = BUILT_IN_KEYS.find((k) => overlaps(mine, k));
  if (builtIn) throw problem('conflict', { code: 'shortcut_clash', detail: `${keys} would take the place of the built-in shortcut ${builtIn}` });
}

// A routine replays with the person's session, so an app or agent acting for them can't write one.
function assertPersonal(ctx: Ctx, ...kinds: Kind[]) {
  if (kinds.includes('routine') && !personal(ctx.c.get('auth')!)) {
    throw problem('forbidden', { detail: "Only the person, signed in or with their own access token, can create or change a routine" });
  }
}
type Kind = keyof typeof TARGETS;
const kindSchema = z.enum(['action', 'place', 'routine']);
const labelSchema = z.string().trim().max(80);

type Row = { id: number; user_id: number; workspace_id: number; keys: string; kind: Kind; target: string; label: string; created_at: number; updated_at: number };

const toShortcut = (r: Row) => ({
  object: 'shortcut' as const, id: r.id, workspaceId: r.workspace_id, keys: r.keys, kind: r.kind,
  target: JSON.parse(r.target) as unknown, label: r.label, createdAt: r.created_at, updatedAt: r.updated_at,
});

const shortcutSchema = z.object({
  object: z.literal('shortcut'), id: z.number().int(), workspaceId: z.number().int(), keys: z.string(), kind: kindSchema,
  target: z.union([actionTarget, placeTarget, routineTarget]), label: z.string(), createdAt: z.number().int(), updatedAt: z.number().int(),
});

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const idParams = z.object({ id: z.coerce.number().int().positive() });

// Someone else's shortcut is a 404, never a 403.
function mine(ctx: Ctx, id: number): Row {
  const row = one<Row>(ctx.deps.db, 'SELECT * FROM shortcuts WHERE id = ? AND user_id = ?', id, ctx.user!.id);
  if (!row) throw notFound();
  ctx.authorize({ workspaceId: row.workspace_id });
  requireRole(ctx.deps.db, row.workspace_id, ctx.user!.id);
  return row;
}

function validationError(pointer: string, detail: string) {
  return problem('validation', {
    detail: '1 field failed validation',
    errors: [{ pointer, detail, code: 'invalid' }],
    legacy: { status: 400, code: 'validation_error', message: `${pointer.slice(1)}: ${detail}` },
  });
}

// A place has to exist in this workspace and be one the person can see; anything else is a 404.
function checkTarget(ctx: Ctx, workspaceId: number, kind: Kind, target: unknown): unknown {
  const parsed = TARGETS[kind].safeParse(target);
  if (!parsed.success) throw validationError('/target', parsed.error.issues[0]?.message ?? 'Not a valid target for this kind');
  const t = parsed.data as z.infer<typeof placeTarget>;
  if (kind === 'place') {
    const { db, user } = { db: ctx.deps.db, user: ctx.user! };
    if (t.place === 'channel') {
      if (requireChannel(db, user.id, t.id!).workspace_id !== workspaceId) throw notFound();
    } else if (t.place === 'conversation') {
      if (requireConversation(db, user.id, t.id!).workspace_id !== workspaceId) throw notFound();
    }
  }
  if (kind === 'routine') {
    const timezone = ctx.user!.timezone || 'UTC';
    const { steps } = parsed.data as z.infer<typeof routineInput>;
    return { steps: steps.map((s) => ({ action: s.action, description: describeAction(ctx.deps.db, ctx.user!.id, timezone, s.action) })) };
  }
  return parsed.data;
}

const describe = (r: Pick<Row, 'kind' | 'target' | 'label'>) => {
  if (r.label) return r.label;
  const t = JSON.parse(r.target);
  if (r.kind === 'action') return `the ${t.action} action`;
  if (r.kind === 'place') return `the ${t.place} place`;
  return 'a routine';
};

function assertFree(ctx: Ctx, workspaceId: number, keys: string, exceptId: number | null) {
  const other = one<Row>(ctx.deps.db,
    'SELECT * FROM shortcuts WHERE user_id = ? AND workspace_id = ? AND keys = ? AND id != ?', ctx.user!.id, workspaceId, keys, exceptId ?? 0);
  if (other) {
    throw problem('conflict', { code: 'shortcut_clash', detail: `${keys} is already bound to ${describe(other)}`, extra: { clashesWith: other.id } });
  }
}

const createBody = z.discriminatedUnion('kind', [
  z.strictObject({ keys: keysSchema, label: labelSchema.default(''), kind: z.literal('action'), target: actionTarget }),
  z.strictObject({ keys: keysSchema, label: labelSchema.default(''), kind: z.literal('place'), target: placeTarget }),
  z.strictObject({ keys: keysSchema, label: labelSchema.default(''), kind: z.literal('routine'), target: routineInput }),
]);

const patchBody = z.strictObject({
  keys: keysSchema.optional(),
  label: labelSchema.optional(),
  kind: kindSchema.optional(),
  target: z.union([actionTarget, placeTarget, routineInput]).optional(),
}).refine((b) => (b.kind === undefined) === (b.target === undefined), { message: 'kind and target change together', path: ['target'] });

const listShortcuts = defineRoute({
  operationId: 'listShortcuts',
  peopleOnly: true,
  method: 'GET',
  path: '/workspaces/:ws/shortcuts',
  summary: 'List your own custom shortcuts in a workspace',
  tags: ['shortcuts'],
  stability: 'beta',
  scopes: ['inbox:read'],
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(shortcutSchema), nextCursor: z.null() }) },
  problems: ['not-found'],
  handler: (ctx) => {
    const ws = ctx.input.params.ws;
    ctx.authorize({ workspaceId: ws });
    requireRole(ctx.deps.db, ws, ctx.user!.id);
    const rows = all<Row>(ctx.deps.db, 'SELECT * FROM shortcuts WHERE user_id = ? AND workspace_id = ? ORDER BY keys LIMIT ?', ctx.user!.id, ws, MAX_PER_PERSON);
    return { body: { object: 'list' as const, data: rows.map(toShortcut), nextCursor: null } };
  },
});

const createShortcut = defineRoute({
  operationId: 'createShortcut',
  peopleOnly: true,
  method: 'POST',
  path: '/workspaces/:ws/shortcuts',
  summary: 'Bind keys to a built-in action, a place or a routine',
  tags: ['shortcuts'],
  stability: 'beta',
  scopes: ['inbox:write'],
  params: wsParams,
  body: createBody,
  responses: { 201: shortcutSchema },
  problems: ['validation', 'not-found', 'conflict'],
  handler: (ctx) => {
    const ws = ctx.input.params.ws;
    const b = ctx.input.body;
    const { db } = ctx.deps;
    ctx.authorize({ workspaceId: ws });
    requireRole(db, ws, ctx.user!.id);
    assertPersonal(ctx, b.kind);
    assertNotBuiltIn(b.kind, b.keys);
    const target = checkTarget(ctx, ws, b.kind, b.target);
    const row = ctx.mutate({ type: 'shortcut', workspaceId: ws }, () => {
      const count = one<{ n: number }>(db, 'SELECT count(*) AS n FROM shortcuts WHERE user_id = ? AND workspace_id = ?', ctx.user!.id, ws)!.n;
      if (count >= MAX_PER_PERSON) {
        throw problem('conflict', { code: 'shortcut_limit', detail: `You can have ${MAX_PER_PERSON} shortcuts in a workspace; delete one first` });
      }
      assertFree(ctx, ws, b.keys, null);
      const at = now();
      const id = Number(run(db, 'INSERT INTO shortcuts (user_id, workspace_id, keys, kind, target, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ctx.user!.id, ws, b.keys, b.kind, JSON.stringify(target), b.label, at, at).lastInsertRowid);
      noteAudit(ctx.requestId, { targetType: 'shortcut', targetId: id });
      return one<Row>(db, 'SELECT * FROM shortcuts WHERE id = ?', id)!;
    });
    return { status: 201, body: toShortcut(row) };
  },
});

const updateShortcut = defineRoute({
  operationId: 'updateShortcut',
  peopleOnly: true,
  method: 'PATCH',
  path: '/shortcuts/:id',
  summary: 'Change a shortcut: its keys, its label, or what it does',
  tags: ['shortcuts'],
  stability: 'beta',
  scopes: ['inbox:write'],
  params: idParams,
  body: patchBody,
  responses: { 200: shortcutSchema },
  problems: ['validation', 'not-found', 'conflict'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const cur = mine(ctx, ctx.input.params.id);
    const b = ctx.input.body;
    const kind = b.kind ?? cur.kind;
    assertPersonal(ctx, cur.kind, kind);
    if (b.keys !== undefined || b.kind !== undefined) assertNotBuiltIn(kind, b.keys ?? cur.keys);
    const target = b.kind ? checkTarget(ctx, cur.workspace_id, b.kind, b.target) : JSON.parse(cur.target);
    const row = ctx.mutate({ type: 'shortcut', id: cur.id, workspaceId: cur.workspace_id }, () => {
      const keys = b.keys ?? cur.keys;
      if (keys !== cur.keys) assertFree(ctx, cur.workspace_id, keys, cur.id);
      run(db, 'UPDATE shortcuts SET keys = ?, kind = ?, target = ?, label = ?, updated_at = ? WHERE id = ?',
        keys, kind, JSON.stringify(target), b.label ?? cur.label, now(), cur.id);
      return one<Row>(db, 'SELECT * FROM shortcuts WHERE id = ?', cur.id)!;
    });
    return { body: toShortcut(row) };
  },
});

const deleteShortcut = defineRoute({
  operationId: 'deleteShortcut',
  peopleOnly: true,
  method: 'DELETE',
  path: '/shortcuts/:id',
  summary: 'Delete a shortcut',
  tags: ['shortcuts'],
  stability: 'beta',
  scopes: ['inbox:write'],
  params: idParams,
  responses: { 200: z.object({ object: z.literal('shortcut'), id: z.number().int(), deleted: z.literal(true) }) },
  problems: ['not-found'],
  handler: (ctx) => {
    const cur = mine(ctx, ctx.input.params.id);
    ctx.mutate({ type: 'shortcut', id: cur.id, workspaceId: cur.workspace_id }, () => run(ctx.deps.db, 'DELETE FROM shortcuts WHERE id = ?', cur.id));
    return { body: { object: 'shortcut' as const, id: cur.id, deleted: true as const } };
  },
});

const runShortcut = defineRoute({
  operationId: 'runShortcut',
  peopleOnly: true,
  method: 'POST',
  path: '/shortcuts/:id/run',
  summary: 'Replay a routine step by step, without the model',
  tags: ['shortcuts'],
  stability: 'beta',
  // Each step is audited as its own request, like the butler's.
  mutating: false,
  scopes: ['inbox:write'],
  params: idParams,
  responses: {
    200: z.object({
      object: z.literal('shortcut_run'),
      results: z.array(z.object({
        action: actionSchema, description: z.string(), ok: z.boolean(), status: z.number(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      })),
    }),
  },
  problems: ['not-found', 'forbidden', 'bad-request'],
  handler: async (ctx) => {
    const cur = mine(ctx, ctx.input.params.id);
    if (cur.kind !== 'routine') throw problem('bad-request', { detail: 'Only a routine can be run' });
    const { dispatch } = butlerDispatch(ctx, cur.workspace_id);
    const { steps } = routineTarget.parse(JSON.parse(cur.target));
    tagAuditPlan(`shortcut:${cur.id}`);
    let results;
    try {
      results = await runActions(dispatch, steps.map((s) => s.action));
    } finally {
      tagAuditPlan(null);
    }
    return { body: { object: 'shortcut_run' as const, results: steps.map((s, i) => ({ ...s, ...results[i]! })) } };
  },
});

const shortcuts: RouteEntry[] = [listShortcuts, createShortcut, updateShortcut, deleteShortcut, runShortcut];
export default shortcuts;
