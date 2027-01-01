import { request } from '../api/client.ts';
import type { Id } from '../api/types.ts';
import { AGENT_SCOPE_GROUP, EMAIL_SCOPE, SCOPE_GROUPS } from './settings/credentials.ts';
import { t } from '../i18n/index.ts';

// The consent screen for an app asking to act as the signed-in person (OAuth act-as-me), or to be
// installed as an agent of its own (actor=app). The page gets the app's authorization request as its
// query string, exactly as /oauth/authorize passed it on.

export type ConsentClient = { clientId: string; name: string; uri: string | null; logoUri: string | null; verified: boolean; host: string | null };
// joined: an app installed before is already in the channel, and stays in it whatever is picked.
export type ConsentChannel = { id: Id; name: string; joined?: boolean };
export type ConsentWorkspace = { id: Id; name: string; canInstallAgent: boolean; channels: ConsentChannel[] };
export type ConsentDetails = {
  object: 'oauth_authorization';
  client: ConsentClient;
  scopes: string[];
  resource: 'api' | 'mcp';
  actor: 'user' | 'app';
  // Whether the app says it's an AI agent; a plain app gets an App badge and is called one.
  ai?: boolean;
  redirectUri: string;
  // Whether the app may be given every workspace the person is in rather than one.
  allWorkspaces?: boolean;
  workspaces: ConsentWorkspace[];
};

export type Decision = { approve: boolean; workspaceId?: Id | null; channelIds?: Id[] | null; scopes?: string[] };

const query = (search: string) => search.replace(/^\?/, '');

export const fetchConsent = (search: string) => request<ConsentDetails>('GET', '/oauth/authorization?' + query(search));

export const decide = (search: string, d: Decision) =>
  request<{ redirectTo: string }>('POST', '/oauth/authorization', { request: query(search), ...d });

// A null workspaceId is every workspace the person is in. An empty channel pick means every channel
// they can see, so it goes out as null.
export function decisionFor(o: { workspaceId: Id | null; channelIds: Id[]; scopes: string[]; requested: string[] }): Decision {
  const all = o.requested.every((s) => o.scopes.includes(s));
  return { approve: true, workspaceId: o.workspaceId, channelIds: o.channelIds.length ? o.channelIds : null, ...(all ? {} : { scopes: o.scopes }) };
}

const CONSENT_GROUPS = [...SCOPE_GROUPS, AGENT_SCOPE_GROUP].map((g) => ({
  group: g,
  scopes: g.scopes.flatMap((s) => (s.scope === 'users:read' ? [s, EMAIL_SCOPE] : [s])),
}));

// The requested scopes in plain words, grouped as the API token settings group them.
export function scopeGroups(scopes: readonly string[]): { title: string; scopes: { scope: string; label: string }[] }[] {
  const known = new Set(CONSENT_GROUPS.flatMap((g) => g.scopes.map((s) => s.scope)));
  const groups = CONSENT_GROUPS
    .map((g) => ({ title: g.group.title, scopes: g.scopes.filter((s) => scopes.includes(s.scope)).map((s) => ({ scope: s.scope, label: s.label })) }))
    .filter((g) => g.scopes.length);
  const other = scopes.filter((s) => !known.has(s));
  return other.length ? [...groups, { title: t('oauthConsent.other'), scopes: other.map((s) => ({ scope: s, label: s })) }] : groups;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// The legend over the permission list: how the app reaches Hidoki, and in which workspace.
export function itCanText(resource: ConsentDetails['resource'], workspaceName?: string): string {
  if (resource === 'mcp') return workspaceName ? t('oAuthConsent.itCanThroughMcpIn', { name: workspaceName }) : t('oAuthConsent.itCanThroughMcp');
  return workspaceName ? t('oAuthConsent.itCanThroughApiIn', { name: workspaceName }) : t('oAuthConsent.itCanThroughApi');
}
