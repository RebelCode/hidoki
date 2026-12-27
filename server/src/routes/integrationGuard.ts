import type { HandlerContext } from '../api/registry.ts';
import { problem } from '../api/problems.ts';
import type { Deps } from '../http.ts';
import { IntegrationError } from '../integrations/http.ts';
import { RateLimiter } from '../ratelimit.ts';

type Ctx = HandlerContext<any, any, any>;

// Failures from GitHub and Notion as problems. The message is fixed text from integrations/http.ts.
function asProblem(err: unknown): never {
  if (!(err instanceof IntegrationError)) throw err;
  const detail = err.message;
  switch (err.kind) {
    case 'not_connected': throw problem('conflict', { code: 'integration_not_connected', detail });
    case 'not_configured': throw problem('conflict', { code: 'integration_not_configured', detail });
    case 'auth': throw problem('conflict', { code: 'integration_token_refused', detail });
    case 'not_found': throw problem('not-found', { code: 'integration_not_found', detail });
    case 'forbidden': throw problem('forbidden', { code: 'integration_forbidden', detail });
    case 'rate_limited': throw problem('rate-limited', { code: 'integration_rate_limited', detail, headers: { 'retry-after': '60' } });
    case 'invalid': throw problem('bad-request', { code: 'integration_refused', detail });
    default: throw problem('busy', { code: 'integration_unavailable', detail });
  }
}

export const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    asProblem(err);
  }
};

// Calls out to GitHub and Notion per person; generous for people, tight enough to stop a loop.
const limiters = new WeakMap<Deps, RateLimiter>();
export function tryLimit(ctx: Ctx, what: string): boolean {
  let limiter = limiters.get(ctx.deps);
  if (!limiter) limiters.set(ctx.deps, (limiter = new RateLimiter(30, 10 * 60 * 1000)));
  return limiter.hit(what, String(ctx.user!.id));
}

export function limit(ctx: Ctx, what: string): void {
  if (!tryLimit(ctx, what)) {
    throw problem('rate-limited', { detail: 'That was a lot of requests just now; try again in a few minutes', headers: { 'retry-after': '60' } });
  }
}
