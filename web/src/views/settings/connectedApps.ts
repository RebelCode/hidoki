import { request } from '../../api/client.ts';
import type { Id } from '../../api/types.ts';
import { scopeSummary } from './credentials.ts';
import { t } from '../../i18n/index.ts';

// Apps the person has allowed to act as them through OAuth, from /me/apps (session only).

export type ConnectedApp = {
  object: 'connected_app';
  id: Id;
  app: { clientId: string; name: string; uri: string | null; verified: boolean; host: string | null };
  // Null when the app may act in every workspace the person is in.
  workspace: { id: Id; name: string } | null;
  // Set when the app was installed as an agent of its own rather than acting as the person. ai is false for a plain app.
  agent?: { id: Id; name: string; ai?: boolean } | null;
  scopes: string[];
  channelIds: Id[] | null;
  resource: 'api' | 'mcp';
  createdAt: number;
  lastUsedAt: number | null;
};

export const listConnectedApps = () => request<{ data: ConnectedApp[] }>('GET', '/me/apps').then((r) => r.data);
export const disconnectApp = (id: Id) => request<{ ok: true }>('DELETE', `/me/apps/${id}`);

export const accessText = (a: Pick<ConnectedApp, 'scopes'>) => scopeSummary({ legacy: false, scopes: a.scopes });

export const resourceText = (a: Pick<ConnectedApp, 'resource'>) => (a.resource === 'mcp' ? 'MCP' : t('settings.connectedApps.restApi'));

export const workspaceText = (a: Pick<ConnectedApp, 'workspace'>) => a.workspace?.name ?? t('settings.account.allYourWorkspaces');

// Admin-registered apps go by name; metadata-document apps also show the site that vouches for them.
export const appSubtitle = (a: Pick<ConnectedApp, 'app'>) => (a.app.verified || !a.app.host ? null : a.app.host);
