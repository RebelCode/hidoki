import type { Credential, CredentialResource, Id, PasswordResetResult } from '../../api/types.ts';
import { joinList, t } from '../../i18n/index.ts';

const agentKeys = (n: number) => t('settings.credentials.agentKeysCreated', { count: n });
const webhookEndpoints = (n: number) => t('settings.credentials.webhookEndpointsSetUp', { count: n });

// The reset confirmation: what else stopped, so the person knows to give their agents new keys.
export function passwordResetLead(r: PasswordResetResult | null | undefined): string {
  const keys = r?.agentKeysRevoked ?? 0;
  const hooks = r?.webhookEndpointsDisabled ?? 0;
  const extra = keys && hooks
    ? t('settings.credentials.keysAndHooksStoppedToo', { keys: agentKeys(keys), hooks: webhookEndpoints(hooks) })
    : keys
      ? t('settings.credentials.keysStoppedToo', { count: keys })
      : hooks
        ? t('settings.credentials.hooksStoppedToo', { count: hooks })
        : '';
  const logins = r?.loginsDisconnected ? t('settings.credentials.googleAndAppleLogins') : '';
  return t('settings.credentials.youReSignedOut', { extra, logins });
}

// What the API tokens settings page says about a token. Scope names match the server's grantable
// set (server/src/auth/credentials.ts); agent-only scopes aren't offered for personal tokens. Labels
// are read as they're shown, since the language is chosen after this loads.
type ScopeLabel = { readonly scope: string; readonly label: string };
export type ScopeGroup = { readonly id: 'read' | 'write' | 'admin' | 'agent'; readonly title: string; readonly hint?: string; readonly scopes: readonly ScopeLabel[] };

export const SCOPE_GROUPS: readonly ScopeGroup[] = [
  {
    id: 'read',
    get title() { return t('settings.credentials.read'); },
    scopes: [
      { scope: 'workspace:read', get label() { return t('settings.credentials.readWorkspaces'); } },
      { scope: 'users:read', get label() { return t('settings.credentials.readPeople'); } },
      { scope: 'channels:read', get label() { return t('settings.credentials.readChannels'); } },
      { scope: 'threads:read', get label() { return t('settings.credentials.readThreads'); } },
      { scope: 'messages:read', get label() { return t('settings.credentials.readMessages'); } },
      { scope: 'files:read', get label() { return t('settings.credentials.readFiles'); } },
      { scope: 'search:read', get label() { return t('settings.credentials.search'); } },
      { scope: 'inbox:read', get label() { return t('settings.credentials.readInbox'); } },
      { scope: 'events:read', get label() { return t('settings.credentials.readEvents'); } },
    ],
  },
  {
    id: 'write',
    get title() { return t('settings.credentials.write'); },
    scopes: [
      { scope: 'threads:write', get label() { return t('settings.credentials.postInThreads'); } },
      { scope: 'messages:write', get label() { return t('settings.credentials.sendMessages'); } },
      { scope: 'reactions:write', get label() { return t('settings.credentials.react'); } },
      { scope: 'files:write', get label() { return t('settings.credentials.uploadFiles'); } },
      { scope: 'inbox:write', get label() { return t('settings.credentials.manageInbox'); } },
      { scope: 'channels:write', get label() { return t('settings.credentials.manageChannels'); } },
    ],
  },
  {
    id: 'admin',
    get title() { return t('settings.credentials.admin'); },
    get hint() { return t('settings.credentials.theseOnlyWorkIn'); },
    scopes: [
      { scope: 'members:admin', get label() { return t('settings.credentials.manageMembers'); } },
      { scope: 'agents:admin', get label() { return t('settings.credentials.manageAgents'); } },
      { scope: 'apps:admin', get label() { return t('settings.credentials.manageApps'); } },
      { scope: 'webhooks:admin', get label() { return t('settings.credentials.manageWebhooks'); } },
      { scope: 'audit:read', get label() { return t('settings.credentials.readTheAuditLog'); } },
      { scope: 'export:admin', get label() { return t('settings.credentials.exportData'); } },
    ],
  },
];

// For agents and the apps installed as one.
export const AGENT_SCOPE_GROUP: ScopeGroup = {
  id: 'agent',
  get title() { return t('admin.agents.agent'); },
  scopes: [
    { scope: 'runs:write', get label() { return t('admin.agents.takeOnTasks'); } },
    { scope: 'interactions:write', get label() { return t('admin.agents.answerButtonPresses'); } },
    { scope: 'approvals:request', get label() { return t('admin.agents.askForApproval'); } },
  ],
};

// For apps only: a personal token sees emails anyway and an agent key never does.
export const EMAIL_SCOPE: ScopeLabel = { scope: 'users:email', get label() { return t('oauthConsent.seePeopleSEmail'); } };

export const EXPIRY_DAYS = [30, 90, 180, 365];

const LABELLED = new Map([...[...SCOPE_GROUPS, AGENT_SCOPE_GROUP].flatMap((g) => g.scopes), EMAIL_SCOPE].map((s) => [s.scope, s]));

// A scope in plain words, or its name when this version doesn't know it.
export const scopeLabel = (scope: string) => LABELLED.get(scope)?.label ?? scope;

export function scopeSummary(c: Pick<Credential, 'legacy' | 'scopes'>): string {
  if (c.legacy) return t('settings.credentials.fullAccessLegacy');
  return joinList(c.scopes.map(scopeLabel));
}

export function audienceLabel(resources: readonly CredentialResource[]): string {
  const api = resources.includes('api');
  const mcp = resources.includes('mcp');
  if (api && mcp) return t('settings.credentials.restApiAndMcp');
  return mcp ? 'MCP' : t('settings.credentials.restApi');
}

export function channelSummary(c: Pick<Credential, 'channelIds'>, names: ReadonlyMap<Id, string>): string {
  if (!c.channelIds) return t('settings.credentials.allChannelsYouCan');
  const known = c.channelIds.map((id) => names.get(id));
  if (known.every((n): n is string => !!n)) return joinList(known.map((n) => '#' + n));
  return t('settings.credentials.channelCount', { count: c.channelIds.length });
}

export function expiryText(c: Pick<Credential, 'legacy' | 'expiresAt'>, now: number, fmt: (at: number) => string): string {
  if (c.legacy) return c.expiresAt ? t('settings.credentials.stopsWorkingReplaceIt', { fmt: fmt(c.expiresAt) }) : t('settings.credentials.replaceItWithA');
  if (c.expiresAt === null) return t('settings.credentials.neverExpires');
  return c.expiresAt <= now ? t('settings.credentials.expired', { fmt: fmt(c.expiresAt) }) : t('settings.credentials.expires', { fmt: fmt(c.expiresAt) });
}
