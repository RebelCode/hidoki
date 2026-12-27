import { bodyLimit } from 'hono/body-limit';
import { HttpError } from '../errors.ts';
import { StripeError } from '../billing/stripe.ts';
import { idParam, requireUser, type RouteModule } from '../http.ts';
import { requireRole } from '../permissions.ts';
import { workspaceJson } from '../services/serialize.ts';
import { getWorkspace } from '../services/workspaces.ts';

const WEBHOOK_BODY_LIMIT = 512 * 1024;

const register: RouteModule = (api, deps) => {
  const { billing, config, db, events } = deps;
  if (!billing) return;

  const admin = (c: Parameters<typeof requireUser>[0]) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    requireRole(db, wsId, user.id, 'ADMIN');
    return { user, wsId };
  };

  const upstream = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (err) {
      if (err instanceof StripeError) {
        console.error('stripe request failed', err.status, err.message);
        throw new HttpError(502, 'billing_unavailable', 'The payment provider could not be reached, try again shortly');
      }
      throw err;
    }
  };

  api.get('/workspaces/:ws/billing', (c) => {
    const { wsId } = admin(c);
    return c.json(billing.state(wsId));
  });

  api.post('/workspaces/:ws/billing/checkout', async (c) => {
    const { user, wsId } = admin(c);
    return c.json(await upstream(() => billing.checkout(wsId, user.email, config.publicUrl)));
  });

  api.post('/workspaces/:ws/billing/portal', async (c) => {
    const { wsId } = admin(c);
    return c.json(await upstream(() => billing.portal(wsId, config.publicUrl)));
  });

  api.post('/billing/stripe-webhook',
    bodyLimit({ maxSize: WEBHOOK_BODY_LIMIT, onError: () => { throw new HttpError(413, 'too_large', 'Payload is too large'); } }),
    async (c) => {
      const raw = await c.req.text();
      const result = await upstream(() => billing.handleWebhook(raw, c.req.header('stripe-signature')));
      if (result.status !== 200) return c.json({ error: { code: 'invalid_signature', message: 'Invalid webhook' } }, 400);
      if (result.workspaceId) {
        const ws = getWorkspace(db, result.workspaceId);
        if (ws) events.toWorkspace(ws.id, 'workspace.updated', workspaceJson(ws, undefined, billing));
      }
      return c.json({ received: true });
    });
};

export default register;