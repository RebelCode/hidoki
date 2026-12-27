import { McpServer, SUPPORTED_PROTOCOL_VERSIONS, createMcpHandler } from '@modelcontextprotocol/server';

// API-SPEC 3.11: serve protocol 2026-07-28 if the pinned SDK release can, otherwise 2025-11-25.
// Checked once, before the server starts, by asking a throwaway handler what it advertises on
// server/discover. A release that serves neither stops the server here rather than at a client.

export const TARGET_PROTOCOL = '2026-07-28';
export const FALLBACK_PROTOCOL = '2025-11-25';

async function advertisedModernVersions(): Promise<string[]> {
  const handler = createMcpHandler(() => new McpServer({ name: 'probe', version: '0' }));
  try {
    const res = await handler.fetch(new Request('http://probe.invalid/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': TARGET_PROTOCOL, 'mcp-method': 'server/discover' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'server/discover',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': TARGET_PROTOCOL, 'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': {} } },
      }),
    }));
    const body = (await res.json().catch(() => null)) as { result?: { supportedVersions?: unknown } } | null;
    const versions = body?.result?.supportedVersions;
    return Array.isArray(versions) ? versions.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  } finally {
    await handler.close();
  }
}

export async function negotiateProtocol(): Promise<string> {
  if ((await advertisedModernVersions()).includes(TARGET_PROTOCOL)) return TARGET_PROTOCOL;
  if (SUPPORTED_PROTOCOL_VERSIONS.includes(FALLBACK_PROTOCOL)) return FALLBACK_PROTOCOL;
  throw new Error(`The MCP SDK serves neither ${TARGET_PROTOCOL} nor ${FALLBACK_PROTOCOL}; pin a release that does`);
}

export const PROTOCOL = await negotiateProtocol();
