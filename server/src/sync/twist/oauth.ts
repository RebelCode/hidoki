import type { FetchFn } from '../../importers/twist/client.ts';

export const TWIST_WEB = 'https://twist.com';

export const SCOPES = [
  'user:read', 'workspaces:read', 'channels:read', 'threads:read', 'threads:write', 'threads:remove', 'comments:read', 'comments:write',
  'comments:remove', 'messages:read', 'messages:write', 'messages:remove', 'reactions:read', 'reactions:write', 'reactions:remove', 'attachments:write',
];

export function authorizeUrl(base: string, clientId: string, state: string, redirectUri: string): string {
  const q = new URLSearchParams({ client_id: clientId, response_type: 'code', scope: SCOPES.join(','), state, redirect_uri: redirectUri });
  return base + '/oauth/authorize?' + q.toString();
}

type Creds = { clientId: string; clientSecret: string };

async function postJson(doFetch: FetchFn, url: string, body: Record<string, string>) {
  return doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
}

export async function exchangeCode(doFetch: FetchFn, base: string, creds: Creds & { code: string; redirectUri: string }): Promise<{ accessToken: string; refreshToken: string | null; expiresIn: number | null; scope: string | null }> {
  const body = { client_id: creds.clientId, client_secret: creds.clientSecret, code: creds.code, grant_type: 'authorization_code', redirect_uri: creds.redirectUri };
  let res = await postJson(doFetch, base + '/oauth/access_token', body);
  if (res.status === 404) res = await postJson(doFetch, base + '/oauth/token', body);
  const data: any = await res.json().catch(() => null);
  const accessToken = data?.access_token ?? data?.accessToken;
  if (!res.ok || typeof accessToken !== 'string') throw new Error('Twist did not accept the authorization code');
  const refreshToken = data.refresh_token ?? data.refreshToken;
  const expiresIn = Number(data.expires_in ?? data.expiresIn);
  return {
    accessToken,
    refreshToken: typeof refreshToken === 'string' ? refreshToken : null,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null,
    scope: typeof data.scope === 'string' ? data.scope : null,
  };
}

export async function revokeToken(doFetch: FetchFn, base: string, creds: Creds & { accessToken: string }): Promise<void> {
  await postJson(doFetch, base + '/oauth/revoke', { client_id: creds.clientId, client_secret: creds.clientSecret, access_token: creds.accessToken })
    .catch(() => undefined);
}
