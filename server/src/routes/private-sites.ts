import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { one } from '../db/db.ts';
import { deletePrivateSite, getPrivateSite, listPrivateSites, privateSiteJson, savePrivateSite, siteOrigin } from '../integrations/private-sites.ts';
import { requireRole } from '../permissions.ts';

// The private sites whose links get a preview in a workspace, managed by its admins. Tokens go in
// and never come out.

const PATH = '/workspaces/:ws/integrations/private-sites';
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const int = () => z.number().int();

const siteSchema = z.object({
  object: z.literal('private_site'), id: int(), workspaceId: int(), name: z.string(), origin: z.string(), createdBy: int().nullable(), createdAt: int(),
});

const wsTarget = (ws: number) => ({ type: 'workspace', id: ws, workspaceId: ws });

const listSites = defineRoute({
  operationId: 'listPrivateSites',
  method: 'GET',
  path: PATH,
  summary: 'The private sites whose links get a preview in this workspace (admins); tokens are never returned',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(siteSchema), nextCursor: z.null() }) },
  problems: ['forbidden'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { ws } = ctx.input.params;
    requireRole(db, ws, ctx.user!.id, 'ADMIN');
    ctx.authorize(wsTarget(ws));
    return { body: { object: 'list', data: listPrivateSites(db, ws).map(privateSiteJson), nextCursor: null } };
  },
});

const addSite = defineRoute({
  operationId: 'addPrivateSite',
  method: 'POST',
  path: PATH,
  summary: 'Connect a site that needs a sign-in, so links to it get a preview (admins). The token goes to that exact origin only, is stored encrypted and never shown again',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  body: z.object({
    name: z.string().trim().min(1).max(60).meta({ examples: ['Help desk'] }),
    origin: z.string().trim().min(1).max(300).meta({ examples: ['https://desk.example.com'] }),
    token: z.string().trim().min(20).max(4000).regex(/^[\x21-\x7e]+$/, 'A token has no spaces'),
  }),
  responses: { 201: siteSchema },
  problems: ['bad-request', 'forbidden', 'conflict'],
  handler: (ctx) => {
    const { db, config } = ctx.deps;
    const { ws } = ctx.input.params;
    const { name, token } = ctx.input.body;
    requireRole(db, ws, ctx.user!.id, 'ADMIN');
    ctx.checkWrite(wsTarget(ws));
    const origin = siteOrigin(ctx.input.body.origin, config.allowHttpWebhooks);
    if (!origin) {
      throw problem('bad-request', { code: 'private_site_address', detail: 'Enter the site’s https address with nothing after it, such as https://desk.example.com' });
    }
    const site = ctx.mutate(wsTarget(ws), () => {
      if (one(db, 'SELECT 1 FROM private_sites WHERE workspace_id = ? AND origin = ?', ws, origin)) {
        throw problem('conflict', { code: 'private_site_exists', detail: 'This site is already connected. Remove it first to change its name or token' });
      }
      const added = savePrivateSite(db, { workspaceId: ws, name, origin, token, userId: ctx.user!.id });
      noteAudit(ctx.requestId, { targetType: 'private_site', targetId: added.id, changes: { origin: [null, origin] } });
      return added;
    });
    return { status: 201, body: privateSiteJson(site) };
  },
});

const removeSite = defineRoute({
  operationId: 'removePrivateSite',
  method: 'DELETE',
  path: `${PATH}/:id`,
  summary: 'Disconnect a private site (admins) and delete its token. Previews already on posts stay',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams.extend({ id: z.coerce.number().int().positive() }),
  responses: { 200: z.object({ ok: z.literal(true) }) },
  problems: ['forbidden', 'not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { ws, id } = ctx.input.params;
    requireRole(db, ws, ctx.user!.id, 'ADMIN');
    const site = getPrivateSite(db, ws, id);
    if (!site) throw problem('not-found');
    ctx.mutate(wsTarget(ws), () => {
      deletePrivateSite(db, site.id);
      noteAudit(ctx.requestId, { targetType: 'private_site', targetId: site.id, changes: { origin: [site.origin, null] } });
    });
    return { body: { ok: true as const } };
  },
});

const routes: RouteEntry[] = [listSites, addSite, removeSite];
export default routes;
