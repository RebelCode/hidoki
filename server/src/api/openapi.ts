import { z } from 'zod';
import { mcpToolRoutes } from '../mcp/tools.ts';
import { PROBLEMS, PROBLEM_TYPE_BASE } from './problems.ts';
import type { RouteEntry } from './registry.ts';
import { CURRENT_VERSION, VERSION_HEADER } from './versions.ts';

// OpenAPI 3.1 built from the registry (API-SPEC 3.13). Zod 4 emits JSON Schema 2020-12, the dialect
// 3.1 uses; schemas named with .meta({ id }) become components.

type Json = Record<string, any>;

const toSchema = (schema: z.ZodType, io: 'input' | 'output'): Json => {
  try {
    return z.toJSONSchema(schema, { target: 'draft-2020-12', io, unrepresentable: 'any', reused: 'inline' }) as Json;
  } catch {
    return {};
  }
};

const problemSchema: Json = {
  type: 'object',
  required: ['type', 'title', 'status', 'detail', 'code', 'requestId', 'retryable'],
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    instance: { type: 'string' },
    code: { type: 'string', description: 'Stable machine-readable code; switch on this.' },
    requestId: { type: 'string' },
    retryable: { type: 'boolean' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        required: ['pointer', 'detail', 'code'],
        properties: { pointer: { type: 'string' }, detail: { type: 'string' }, code: { type: 'string' }, location: { enum: ['query', 'path'] } },
      },
    },
  },
  additionalProperties: true,
};

export function buildOpenApi(entries: readonly RouteEntry[], opts: { title?: string } = {}): Json {
  const schemas: Json = { Problem: problemSchema };
  const scopes = new Set<string>();

  // Hoist this call's $defs into components and point the refs at them.
  // Zod names unnamed recursive schemas __schemaN per call, so those get a number of their own here.
  let anonymous = 0;
  const adopt = (js: Json): Json => {
    const { $defs, $schema, ...rest } = js;
    let text = JSON.stringify(rest);
    const defs = Object.entries<Json>($defs ?? {});
    const prefix = defs.some(([id]) => id.startsWith('__schema')) ? `Anonymous${++anonymous}_` : '';
    const rename = (id: string) => (id.startsWith('__schema') ? prefix + id.slice(2) : id);
    for (const [id] of defs) text = text.replaceAll(`#/$defs/${id}"`, `#/components/schemas/${rename(id)}"`);
    for (const [id, def] of defs) {
      let d = JSON.stringify(def);
      for (const [other] of defs) d = d.replaceAll(`#/$defs/${other}"`, `#/components/schemas/${rename(other)}"`);
      schemas[rename(id)] = JSON.parse(d);
    }
    return JSON.parse(text);
  };

  const parameters = (schema: z.ZodType | undefined, where: 'path' | 'query'): Json[] => {
    if (!schema) return [];
    const js = adopt(toSchema(schema, 'input'));
    const required = new Set<string>(js.required ?? []);
    return Object.entries<Json>(js.properties ?? {}).map(([name, s]) => ({
      name, in: where, required: where === 'path' || required.has(name), schema: s,
    }));
  };

  const paths: Json = {};
  const tools = mcpToolRoutes();
  const sorted = [...entries].sort((a, b) => a.spec.path.localeCompare(b.spec.path) || a.spec.method.localeCompare(b.spec.method));
  for (const { spec } of sorted) {
    const path = spec.path.replace(/:(\w+)/g, '{$1}');
    const secured = spec.auth !== 'none';
    for (const s of spec.scopes ?? []) scopes.add(s);
    const responses: Json = {};
    for (const [status, schema] of Object.entries(spec.responses ?? {})) {
      responses[status] = status === '204'
        ? { description: 'No content' }
        : { description: 'Success', content: { 'application/json': { schema: adopt(toSchema(schema, 'output')) } } };
    }
    if (spec.operationId === 'streamEvents') responses['200'] = { description: 'Server-sent events', content: { 'text/event-stream': { schema: { type: 'string' } } } };
    if (!Object.keys(responses).length) responses['200'] = { description: 'Success' };
    for (const slug of new Set(spec.problems ?? [])) {
      const p = PROBLEMS[slug];
      const key = String(p.status);
      responses[key] ??= { description: p.title, content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } };
    }
    const toolsFor = tools.filter((t) => t.method === spec.method && t.path === spec.path).map(({ name, rename }) => ({ name, rename }));
    const body = spec.body ? adopt(toSchema(spec.body, 'input')) : null;
    (paths[path] ??= {})[spec.method.toLowerCase()] = {
      operationId: spec.operationId,
      summary: spec.summary,
      ...(spec.tags?.length ? { tags: spec.tags } : {}),
      security: !secured ? [] : spec.sessionOnly ? [{ session: [...(spec.scopes ?? [])] }] : [
        { bearer: [...(spec.scopes ?? [])] }, { oauth2: [...(spec.scopes ?? [])] }, { session: [...(spec.scopes ?? [])] },
      ],
      parameters: [...parameters(spec.params, 'path'), ...parameters(spec.query, 'query')],
      ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
      responses,
      'x-hidoki-cost': spec.cost ?? 1,
      ...(spec.costPer ? { 'x-hidoki-cost-per': spec.costPer } : {}),
      // A GET is safe to retry; a POST is when it carries an Idempotency-Key.
      'x-hidoki-idempotent': spec.idempotent ?? (spec.method === 'POST' || spec.method === 'GET'),
      ...(spec.sessionOnly ? { 'x-hidoki-session-only': true } : {}),
      ...(toolsFor.length ? { 'x-hidoki-mcp-tools': toolsFor } : {}),
      ...(spec.stability && spec.stability !== 'stable' ? { 'x-hidoki-stability': spec.stability } : {}),
    };
  }

  const sortedScopes = [...scopes].sort();
  return {
    openapi: '3.1.0',
    info: { title: opts.title ?? 'Hidoki API', version: CURRENT_VERSION, description: `Send ${VERSION_HEADER}: ${CURRENT_VERSION} to get problem+json errors. Problem types live under ${PROBLEM_TYPE_BASE}.` },
    servers: [{ url: '/api/v1' }],
    paths,
    components: {
      schemas: Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => a.localeCompare(b))),
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'API token, personal access token, agent key or OAuth access token' },
        oauth2: {
          type: 'oauth2',
          flows: {
            authorizationCode: { authorizationUrl: '/oauth/authorize', tokenUrl: '/oauth/token', scopes: Object.fromEntries(sortedScopes.map((s) => [s, s])) },
          },
        },
        session: {
          type: 'apiKey', in: 'cookie', name: 'hidoki_session',
          description: "A signed-in person's session. It holds every scope an operation lists; the operation then checks the person's workspace role, so an admin-only call answers a member with 403 or 404.",
        },
      },
    },
  };
}
