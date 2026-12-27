import type { Hono } from 'hono';
import { SCOPES } from '../auth/credentials.ts';
import { DEFAULT_SCOPES, issuer, resourceUri } from '../auth/oauth.ts';
import { BRAND } from '../brand.ts';
import type { Deps } from '../http.ts';

// RFC 8414 authorization server metadata and RFC 9728 protected-resource metadata, one document per
// resource at its path-suffixed URL. Public and CORS-open, because browser-based MCP clients read them.

// The iOS app's App ID (team id + bundle id). Apple fetches this file to let the app offer this server's saved
// passwords; a self-hosted server serves the same document at its own domain.
export const APPLE_APP_ID = 'V39FW47X6K.com.jeangalea.hidoki';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'mcp-protocol-version' };

export function mountWellKnown(app: Hono<any>, deps: Pick<Deps, 'config'>): void {
  const { config } = deps;
  const base = issuer(config);
  const serve = (path: string, doc: () => unknown) => {
    app.options(path, (c) => c.body(null, 204, CORS));
    app.get(path, (c) => c.body(JSON.stringify(doc()), 200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600', ...CORS }));
  };

  serve('/.well-known/oauth-authorization-server', () => ({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    scopes_supported: [...SCOPES],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  }));

  // Apple's CDN reads it as plain JSON with no redirect, so it's served directly and never falls through to the web app.
  app.get('/.well-known/apple-app-site-association', (c) =>
    c.body(JSON.stringify({ webcredentials: { apps: [APPLE_APP_ID] } }), 200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' }));

  for (const resource of ['mcp', 'api'] as const) {
    const suffix = resource === 'mcp' ? '/mcp' : '/api/v1';
    serve(`/.well-known/oauth-protected-resource${suffix}`, () => ({
      resource: resourceUri(config, resource),
      resource_name: resource === 'mcp' ? `${BRAND.name} MCP server` : `${BRAND.name} API`,
      authorization_servers: [base],
      // MCP clients ask for every scope a resource lists unless told otherwise, so /mcp lists the
      // person-level set its tools need rather than the admin scopes.
      scopes_supported: resource === 'mcp' ? [...DEFAULT_SCOPES] : [...SCOPES],
      bearer_methods_supported: ['header'],
    }));
  }
}
