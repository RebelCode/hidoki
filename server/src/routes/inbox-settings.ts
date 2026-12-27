import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { defineRoute } from '../api/registry.ts';
import { requireRole } from '../permissions.ts';
import { GROUP_BY, getInboxSettings, inboxSettingsSchema, QUIET_DAYS, setInboxSettings } from '../services/inbox-triage.ts';

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const settingsOut = inboxSettingsSchema.extend({ object: z.literal('inbox_settings'), workspaceId: z.number().int() });

const out = (workspaceId: number, s: ReturnType<typeof getInboxSettings>) => ({ object: 'inbox_settings' as const, workspaceId, ...s });

const getSettings = defineRoute({
  operationId: 'getInboxSettings',
  method: 'GET',
  path: '/workspaces/:ws/inbox-settings',
  summary: 'Read how you group your inbox and after how many days read threads go quiet',
  tags: ['inbox'],
  stability: 'beta',
  scopes: ['inbox:read'],
  params: wsParams,
  responses: { 200: settingsOut },
  problems: ['not-found'],
  handler: (ctx) => {
    const ws = ctx.input.params.ws;
    ctx.authorize({ workspaceId: ws });
    requireRole(ctx.deps.db, ws, ctx.user!.id);
    return { body: out(ws, getInboxSettings(ctx.deps.db, ctx.user!.id, ws)) };
  },
});

const updateSettings = defineRoute({
  operationId: 'updateInboxSettings',
  method: 'PATCH',
  path: '/workspaces/:ws/inbox-settings',
  summary: `Group your inbox by ${GROUP_BY.join(', ')}, and choose after how many days (${QUIET_DAYS.join(', ')}; 0 is never) read threads with nothing new step aside into Quiet`,
  tags: ['inbox'],
  stability: 'beta',
  scopes: ['inbox:write'],
  params: wsParams,
  body: z.strictObject({ groupBy: inboxSettingsSchema.shape.groupBy.optional(), quietDays: inboxSettingsSchema.shape.quietDays.optional() }),
  responses: { 200: settingsOut },
  problems: ['validation', 'not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const ws = ctx.input.params.ws;
    const user = ctx.user!;
    ctx.authorize({ workspaceId: ws });
    requireRole(db, ws, user.id);
    const next = ctx.mutate({ type: 'inbox_settings', workspaceId: ws }, () => {
      const before = getInboxSettings(db, user.id, ws);
      const next = setInboxSettings(db, user.id, ws, ctx.input.body);
      const changes = Object.fromEntries((Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== before[k]).map((k) => [k, [before[k], next[k]] as const]));
      noteAudit(ctx.requestId, { targetType: 'user', targetId: user.id, changes });
      return next;
    });
    return { body: out(ws, next) };
  },
});

export default [getSettings, updateSettings];
