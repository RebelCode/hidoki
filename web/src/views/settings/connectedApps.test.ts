import { afterEach, describe, expect, it } from 'vitest';
import { setTransport } from '../../api/client.ts';
import { accessText, appSubtitle, disconnectApp, listConnectedApps, resourceText, workspaceText, type ConnectedApp } from './connectedApps.ts';

const app = (over: Partial<ConnectedApp> = {}): ConnectedApp => ({
  object: 'connected_app', id: 7, app: { clientId: 'https://tools.example/c.json', name: 'Claude', uri: null, verified: false, host: 'tools.example' },
  workspace: { id: 1, name: 'Acme' }, scopes: ['threads:read', 'threads:write'], channelIds: null, resource: 'mcp', createdAt: 1, lastUsedAt: null, ...over,
});

describe('Connected apps', () => {
  afterEach(() => setTransport({ fetch: (input, init) => fetch(input, init) }));

  it('describes access, resource and who vouches for the app', () => {
    expect(accessText(app())).toBe('Read threads, Post in threads');
    expect(resourceText(app())).toBe('MCP');
    expect(resourceText(app({ resource: 'api' }))).toBe('REST API');
    expect(workspaceText(app())).toBe('Acme');
    expect(workspaceText(app({ workspace: null }))).toBe('All your workspaces');
    expect(appSubtitle(app())).toBe('tools.example');
    expect(appSubtitle(app({ app: { ...app().app, verified: true } }))).toBe(null);
  });

  it('lists and disconnects through the session-only routes', async () => {
    const calls: string[] = [];
    setTransport({
      fetch: async (url, init) => {
        calls.push(`${init.method} ${url}`);
        return new Response(JSON.stringify(init.method === 'GET' ? { object: 'list', data: [app()], nextCursor: null } : { ok: true }), { status: 200 });
      },
    });
    expect((await listConnectedApps())[0]!.id).toBe(7);
    await disconnectApp(7);
    expect(calls).toEqual(['GET /api/v1/me/apps', 'DELETE /api/v1/me/apps/7']);
  });
});
