import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { defineRoute } from '../api/registry.ts';
import { requireRole } from '../permissions.ts';
import { getNotificationSettings, levelSchema, MOBILE_DELAYS, setNotificationSettings, settingsSchema } from '../services/notification-settings.ts';

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const settingsOut = settingsSchema.extend({ object: z.literal('notification_settings'), workspaceId: z.number().int() });

const out = (workspaceId: number, s: ReturnType<typeof getNotificationSettings>) => ({ object: 'notification_settings' as const, workspaceId, ...s });

const getSettings = defineRoute({
  operationId: 'getNotificationSettings',
  peopleOnly: true,
  method: 'GET',
  path: '/workspaces/:ws/notification-settings',
  summary: 'Read your notification levels and mobile delay in a workspace',
  tags: ['me'],
  stability: 'beta',
  scopes: ['inbox:read'],
  params: wsParams,
  responses: { 200: settingsOut },
  problems: ['not-found'],
  handler: (ctx) => {
    const ws = ctx.input.params.ws;
    ctx.authorize({ workspaceId: ws });
    requireRole(ctx.deps.db, ws, ctx.user!.id);
    return { body: out(ws, getNotificationSettings(ctx.deps.db, ctx.user!.id, ws)) };
  },
});

const updateSettings = defineRoute({
  operationId: 'updateNotificationSettings',
  peopleOnly: true,
  method: 'PATCH',
  path: '/workspaces/:ws/notification-settings',
  summary: `Choose what reaches you on desktop, mobile and email, and how long mobile waits (${MOBILE_DELAYS.join(', ')} minutes)`,
  tags: ['me'],
  stability: 'beta',
  scopes: ['inbox:write'],
  params: wsParams,
  body: z.strictObject({
    desktop: levelSchema.optional(),
    mobile: levelSchema.optional(),
    email: levelSchema.optional(),
    mobileDelay: settingsSchema.shape.mobileDelay.optional(),
  }),
  responses: { 200: settingsOut },
  problems: ['validation', 'not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const ws = ctx.input.params.ws;
    const user = ctx.user!;
    requireRole(db, ws, user.id);
    const next = ctx.mutate({ type: 'notification_settings', workspaceId: ws }, () => {
      const before = getNotificationSettings(db, user.id, ws);
      const next = setNotificationSettings(db, user.id, ws, ctx.input.body);
      const changes = Object.fromEntries((Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== before[k]).map((k) => [k, [before[k], next[k]] as const]));
      noteAudit(ctx.requestId, { targetType: 'user', targetId: user.id, changes });
      return next;
    });
    return { body: out(ws, next) };
  },
});

export default [getSettings, updateSettings];
