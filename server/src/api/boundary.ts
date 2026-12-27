import type { Credential } from '../auth/credentials.ts';
import { channelFenced, hasScope, unfenceableScopes } from '../auth/credentials.ts';
import { tx, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import { problem, type ProblemError } from './problems.ts';

// The one mutation boundary REST, MCP, the Twist compat re-dispatch and any future WebSocket
// write pass through (API-SPEC 3.13). Later packages extend it with addCheck and addCommitHook
// rather than editing this file.

export type Operation = {
  operationId: string;
  method: string;
  scopes: readonly string[];
  sessionOnly: boolean;
  mutating: boolean;
  // Cost units a call spends from rate limits and agent budgets (API-SPEC 3.7); 1 when unset.
  cost?: number;
  // Posts the call spends from agent budgets, when its body decides (a conversation started with a message).
  posts?: number;
};

export type Target = {
  type?: string;
  id?: number;
  workspaceId?: number | null;
  channelId?: number | null;
  conversationId?: number | null;
};

// Which person or app an agent acts for, and through what (filled in by P9 and P11).
export type Delegation = { clientId?: number | null; grantId?: number | null; runId?: number | null; generation?: number | null } | null;

export type Decision =
  | { outcome: 'allow' }
  | { outcome: 'deny'; problem: ProblemError }
  | { outcome: 'needs-approval'; policy: string };

export type CheckInput = { operation: Operation; target: Target | null; credential: Credential; delegation: Delegation };
export type Check = (input: CheckInput) => Decision | undefined;

export type MutationContext = {
  operation: Operation;
  credential: Credential | null;
  user: UserRow | null;
  target: Target;
  delegation: Delegation;
  requestId: string;
};
export type CommitHook = (ctx: MutationContext & { result: unknown }) => void;

const deny = (p: ProblemError): Decision => ({ outcome: 'deny', problem: p });

// For a write that isn't a registry operation (the OAuth endpoints, the older routes), so it can
// still go through mutate and get its audit row.
export const insufficientScope = (missing: readonly string[]) => problem('insufficient-scope', {
  detail: `This credential lacks ${missing.join(', ')}`,
  headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${missing.join(' ')}"` },
  extra: { scope: missing.join(' ') },
});

export const syntheticOperation = (operationId: string): Operation => ({ operationId, method: 'POST', scopes: [], sessionOnly: false, mutating: true });

export class Boundary {
  readonly db: DB;
  private checks: Check[] = [];
  private hooks: CommitHook[] = [];
  private depth = 0;

  constructor(db: DB) {
    this.db = db;
  }

  addCheck(check: Check): void {
    this.checks.push(check);
  }

  addCommitHook(hook: CommitHook): void {
    this.hooks.push(hook);
  }

  // Order matters: the credential-kind rule comes before any scope, so no scope, role or legacy
  // wildcard can unlock a session-only operation.
  authorize(operation: Operation, target: Target | null, credential: Credential, delegation: Delegation = null): Decision {
    if (operation.sessionOnly && credential.kind !== 'session') {
      return deny(problem('forbidden', { code: 'session_required', detail: 'This needs a signed-in session, not an API credential' }));
    }
    const missing = operation.scopes.filter((s) => !hasScope(credential, s));
    if (missing.length) return deny(insufficientScope(missing));
    if (channelFenced(credential) && unfenceableScopes(operation.scopes).length) {
      return deny(problem('forbidden', { code: 'channel_limited', detail: "A credential limited to channels can't act on the whole workspace" }));
    }
    if (target?.workspaceId != null && credential.workspaceId != null && target.workspaceId !== credential.workspaceId) {
      return deny(problem('not-found'));
    }
    if (target?.channelId != null && credential.channelIds && !credential.channelIds.includes(target.channelId)) {
      return deny(problem('not-found'));
    }
    for (const check of this.checks) {
      const decision = check({ operation, target, credential, delegation });
      if (decision && decision.outcome !== 'allow') return decision;
    }
    return { outcome: 'allow' };
  }

  // Runs fn and every commit hook in one synchronous transaction: a hook that throws rolls the
  // write back. A nested mutate joins the outer one and its hooks run once, with the outer result.
  mutate<T>(ctx: MutationContext, fn: () => T): T {
    if (this.depth > 0) return fn();
    return tx(this.db, () => {
      this.depth++;
      try {
        const result = fn();
        for (const hook of this.hooks) hook({ ...ctx, result });
        return result;
      } finally {
        this.depth--;
      }
    });
  }
}
