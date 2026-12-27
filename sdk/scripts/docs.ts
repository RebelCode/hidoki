import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PROBLEMS } from '../../server/src/api/problems.ts';

// Dev-only: builds docs/api/reference/*.md, docs/api/problems.md and docs/llms.txt from
// docs/api/openapi.json. The hand-written guides sit beside them in docs/api/.

type J = Record<string, any>;
const root = path.resolve(import.meta.dirname, '../..');
const doc: J = JSON.parse(readFileSync(path.join(root, 'docs/api/openapi.json'), 'utf8'));

const HINTS: Record<string, unknown> = {
  title: 'Release plan', content: 'Draft attached.', name: 'Example', body: 'Details', email: 'ada@example.com', q: 'release', emoji: '👍', userId: 2,
  targetType: 'thread', decision: 'approve', start: '22:00', end: '07:00', keys: 'g i', limit: 20, until: 4102444800, url: 'https://example.com/hook', types: ['thread.created'], password: 'your-password',
};

// Samples one operation needs that the shared hints don't fit: query parameters, and body fields the
// schema can't mark as required (one of several, or a rule's days).
const OPERATION_HINTS: Record<string, Record<string, unknown>> = {
  proxyMedia: { url: 'https://example.com/photo.png' },
  suggestFollowUps: { threadId: 1 },
  createScheduledPost: { kind: 'thread', channelId: 1, title: 'Release plan', content: 'Draft attached.', sendAt: 1798794000 },
  createRecurringThread: { rule: { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' }, startsAt: 1798794000 },
};

function sample(s: J | undefined, name = ''): unknown {
  if (!s || (s as unknown) === true) return name in HINTS ? HINTS[name] : {};
  if (s.$ref) return {};
  if ('const' in s) return s.const;
  if (Array.isArray(s.examples) && s.examples.length) return s.examples[0];
  if (s.enum) return s.enum[0];
  const pick = s.anyOf ?? s.oneOf;
  if (pick) return sample(pick.find((x: J) => x.type !== 'null') ?? pick[0], name);
  const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== 'null') : s.type;
  if (name in HINTS && (type === 'array' || type === 'string' || type === 'integer' || type === 'number')) return HINTS[name];
  switch (type) {
    case 'string': {
      const text = /Url|Uri/.test(name) ? 'https://example.com' : name || 'text';
      return text.padEnd(s.minLength ?? 0, 'x');
    }
    case 'integer': case 'number': return 1;
    case 'boolean': return true;
    case 'array': return [sample(s.items)];
    default: {
      const out: Record<string, unknown> = {};
      // A password confirms a destructive call for accounts that have one, so the sample shows it.
      const shown = [...(s.required ?? []), ...(s.properties?.password && !s.required?.includes('password') ? ['password'] : [])];
      for (const k of shown) out[k] = sample(s.properties?.[k], k);
      return out;
    }
  }
}

const brace = (p: string) => p;

function operation(path_: string, method: string, op: J): string {
  const params = (op.parameters ?? []) as J[];
  const pathParams = params.filter((p) => p.in === 'path');
  const query = params.filter((p) => p.in === 'query');
  const body = op.requestBody?.content?.['application/json']?.schema;
  const scopes: string[] = Object.values<string[]>(op.security?.[0] ?? {})[0] ?? [];
  const pathSample = (name: string) => sample(pathParams.find((p) => p.name === name)?.schema, name);
  const url = brace(path_).replace(/\{(\w+)\}/g, (_, name: string) => String(pathSample(name)));
  const bodyJson = body ? JSON.stringify(OPERATION_HINTS[op.operationId] ? { ...(sample(body) as J), ...OPERATION_HINTS[op.operationId] } : sample(body)) : null;
  const required = query.filter((p) => p.required);
  const querySample = (p: J) => OPERATION_HINTS[op.operationId]?.[p.name] ?? sample(p.schema, p.name);
  const tsInput: string[] = [];
  if (pathParams.length) tsInput.push(`params: { ${pathParams.map((p) => `${p.name}: ${JSON.stringify(pathSample(p.name))}`).join(', ')} }`);
  if (required.length) tsInput.push(`query: { ${required.map((p) => `${p.name}: ${JSON.stringify(querySample(p))}`).join(', ')} }`);
  if (bodyJson) tsInput.push(`body: ${bodyJson}`);
  const lines: string[] = [];
  lines.push(`## ${op.operationId}`, '', op.summary, '', `\`${method.toUpperCase()} /api/v1${path_}\`${scopes.length ? ` · scopes: ${scopes.map((s) => `\`${s}\``).join(', ')}` : op.security?.length === 0 ? ' · no authentication' : ''}${op['x-hidoki-session-only'] ? ' · session only' : ''}${op['x-hidoki-stability'] ? ` · ${op['x-hidoki-stability']}` : ''}`, '');
  if (pathParams.length || query.length) {
    lines.push('| Parameter | In | Type | |', '|---|---|---|---|');
    for (const p of [...pathParams, ...query]) lines.push(`| \`${p.name}\` | ${p.in} | ${p.schema?.type ?? (p.schema?.enum ? 'enum' : 'any')} | ${p.required ? 'required' : ''} |`);
    lines.push('');
  }
  if (body?.properties) {
    const req = new Set<string>(body.required ?? []);
    lines.push('Body fields: ' + Object.keys(body.properties).map((k) => `\`${k}\`${req.has(k) ? ' (required)' : ''}`).join(', '), '');
  }
  const names = (op['x-hidoki-mcp-tools'] ?? []).map((t: J) => `\`${t.name}\``);
  if (names.length) lines.push(`MCP tool: ${names.join(', ')}`, '');
  const q = required.length ? '?' + required.map((p) => `${p.name}=${encodeURIComponent(String(querySample(p)))}`).join('&') : '';
  lines.push('```sh', `curl -X ${method.toUpperCase()} "$HIDOKI_URL/api/v1${url}${q}" \\`, '  -H "Authorization: Bearer $HIDOKI_TOKEN" \\', '  -H "Hidoki-Version: 2026-11-24"' + (bodyJson ? ' \\' : ''));
  if (bodyJson) lines.push('  -H "Content-Type: application/json" \\', `  -d '${bodyJson}'`);
  lines.push('```', '', '```ts', `await hidoki.call('${op.operationId}'${tsInput.length ? `, { ${tsInput.join(', ')} }` : ''});`, '```', '');
  return lines.join('\n');
}

const SLUG_ADVICE: Record<string, string> = {
  'invalid-json': 'Fix the body and resend.',
  'bad-request': 'Read `detail`; the request can\'t succeed as sent.',
  validation: 'Each entry in `errors` names a field by JSON pointer (`location` says query or path for those). Fix them and resend.',
  unauthorized: 'Send a valid token. A revoked or expired token lands here.',
  'insufficient-scope': 'The token lacks a scope the operation needs. Create one with it, or ask for it again over OAuth.',
  forbidden: 'The credential can\'t do this to this target: a policy, a role, a channel limit or a credential kind.',
  'not-found': 'The object doesn\'t exist or the credential can\'t see it. The two look the same on purpose.',
  conflict: 'The object is in a state that blocks this. Re-read it and decide again.',
  archived: 'Unarchive the target first, or write somewhere else.',
  'idempotency-in-progress': 'The first request with this key is still running. Retry after a moment with the same key.',
  'version-mismatch': 'Someone changed the object since you read it. Re-read, merge, resend.',
  'idempotency-key-reused': 'The key belongs to a different request. Use a fresh key for a new request; reuse one only to retry the same request.',
  'reauth-required': 'Sign in again, then repeat. Session-only operations need a login from the last 10 minutes.',
  'stale-run': 'The run was reassigned. Stop work on it and claim the next one.',
  'too-large': 'Send less.',
  'quota-exceeded': 'The workspace\'s storage is full.',
  'unsupported-media-type': 'The content is of a type this operation doesn\'t accept. The image proxy takes PNG, JPEG, GIF, WebP and AVIF only.',
  'rate-limited': 'Wait for `Retry-After`, then retry. The SDK does this itself.',
  'budget-exhausted': 'The agent\'s budget is spent; it resets on the schedule in `Retry-After`.',
  'unsupported-version': 'Send a version listed in `supported`.',
  'bad-gateway': 'The outside host failed, timed out or answered with something unusable. Retry later.',
  busy: 'Retry after a moment.',
  internal: 'Retry with the same idempotency key; quote `requestId` if it persists.',
};

export function render(): Record<string, string> {
  const out: Record<string, string> = {};
  const byTag = new Map<string, string[]>();
  const ops = Object.entries<J>(doc.paths).flatMap(([p, methods]) => Object.entries<J>(methods).map(([m, op]) => ({ p, m, op })));
  for (const { p, m, op } of ops) {
    const tag = op.tags?.[0] ?? 'other';
    (byTag.get(tag) ?? byTag.set(tag, []).get(tag)!).push(operation(p, m, op));
  }
  const tags = [...byTag.keys()].sort();
  for (const tag of tags) {
    out[`api/reference/${tag}.md`] = `# ${tag[0]!.toUpperCase()}${tag.slice(1)}\n\nExamples assume \`HIDOKI_URL\` and \`HIDOKI_TOKEN\` in the environment and a \`hidoki\` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).\n\n${byTag.get(tag)!.join('\n')}`;
  }
  out['api/reference/README.md'] = `# Reference\n\n${tags.map((t) => `- [${t}](${t}.md)`).join('\n')}\n`;

  const rows = Object.entries(PROBLEMS).map(([slug, p]) => `## ${slug}\n\n${p.status} \`${p.code}\`. ${p.title}.${p.retryable ? ' Retryable.' : ''}\n\n${SLUG_ADVICE[slug] ?? ''}\n`);
  out['api/problems.md'] = `# Problems\n\nErrors on a dated API version are \`application/problem+json\` (RFC 9457). \`type\` is \`/problems/<slug>\` and lands on the section below; \`code\` is the stable value to switch on.\n\n\`\`\`json\n{ "type": "/problems/not-found", "title": "Not found", "status": 404, "detail": "Not found", "instance": "/api/v1/requests/req_abc", "code": "not_found", "requestId": "req_abc", "retryable": false }\n\`\`\`\n\n${rows.join('\n')}`;

  const guides = ['quickstart', 'agents', 'webhooks', 'events', 'oauth', 'mcp', 'rate-limits', 'versions', 'sdk', 'problems'];
  out['llms.txt'] = `# Hidoki\n\n> Open-source threaded communication for small teams and their agents. The API is REST under /api/v1, with an OpenAPI 3.1 document, a TypeScript SDK and a remote MCP server.\n\n## Guides\n\n${guides.map((g) => `- [${g}](/llms/${g}.md)`).join('\n')}\n\n## Reference\n\n- [openapi.json](/llms/openapi.json)\n${tags.map((t) => `- [${t}](/llms/reference/${t}.md)`).join('\n')}\n`;
  return out;
}

if (import.meta.main) {
  const files = render();
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, 'docs', rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  console.log(`${Object.keys(files).length} files`);
}
