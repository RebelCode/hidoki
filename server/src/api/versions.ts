import type { Context } from 'hono';
import { BRAND } from '../brand.ts';
import { errorBody } from '../errors.ts';
import { problem, problemBody, type ProblemError } from './problems.ts';

// Every per-version difference lives in this file, so handlers only know the newest shape.

export const LEGACY_VERSION = 'legacy';
export const CURRENT_VERSION = '2026-11-24';
export const VERSIONS: readonly string[] = [LEGACY_VERSION, CURRENT_VERSION];
export const VERSION_HEADER = `${BRAND.name}-Version`;

// version -> { deprecation, sunset, link } once a successor ships (RFC 9745, RFC 8594).
const DEPRECATIONS: Record<string, { deprecation: string; sunset: string; link: string }> = {};

type Rewrite = (body: unknown) => unknown;
// version -> operationId -> rewrite from the newest shape to that version's shape. Routes moved
// into the registry with a breaking change register their legacy shape here.
const RESPONSE_REWRITES: Record<string, Record<string, Rewrite>> = { [LEGACY_VERSION]: {} };
// version -> operationId -> rewrite from that version's input to the newest shape.
const REQUEST_REWRITES: Record<string, Record<string, Rewrite>> = { [LEGACY_VERSION]: {} };

export const isKnownVersion = (v: string) => VERSIONS.includes(v);

export function requestedVersion(c: Context): string | null {
  const v = c.req.header(VERSION_HEADER)?.trim();
  if (!v) return null;
  if (!isKnownVersion(v)) {
    throw problem('unsupported-version', { detail: `${VERSION_HEADER} must be one of: ${VERSIONS.join(', ')}`, extra: { supported: VERSIONS } });
  }
  return v;
}

// The header wins; otherwise the credential's pinned version; sessions and anonymous calls get the newest.
export const effectiveVersion = (header: string | null, pinned: string | null | undefined) => header ?? pinned ?? CURRENT_VERSION;

export const rewriteRequest = (version: string, operationId: string, input: unknown) =>
  REQUEST_REWRITES[version]?.[operationId]?.(input) ?? input;

export const rewriteResponse = (version: string, operationId: string, body: unknown) =>
  RESPONSE_REWRITES[version]?.[operationId]?.(body) ?? body;

export function applyDeprecation(c: Context, version: string): void {
  const d = DEPRECATIONS[version];
  if (!d) return;
  c.header('Deprecation', d.deprecation);
  c.header('Sunset', d.sunset);
  c.header('Link', `<${d.link}>; rel="deprecation"`);
}

export function renderProblem(c: Context, p: ProblemError, version: string, requestId: string): Response {
  for (const [k, v] of Object.entries(p.headers)) c.header(k, v);
  if (version === LEGACY_VERSION) {
    const legacy = p.legacy ?? { status: p.status, code: p.code, message: p.message };
    return c.json(errorBody(legacy.code, legacy.message), legacy.status as 400);
  }
  return c.body(JSON.stringify(problemBody(p, requestId)), p.status as 400, { 'content-type': 'application/problem+json' });
}
