import type { Context, Hono } from 'hono';
import { LEGACY_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { resolveCredential } from '../auth/credentials.ts';
import { BRAND } from '../brand.ts';
import { all } from '../db/db.ts';
import type { Api, Deps } from '../http.ts';
import { multipartBoundary } from '../upload.ts';
import { attachmentOut } from './wire.ts';

// The workspaces a call that names none is about: the one the token is bound to, or else all of the
// person's, in the order /auth/me lists them.
export function callerWorkspaces(deps: Deps, authorization: string | undefined): number[] {
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const r = token ? resolveCredential(deps.db, token, 'api') : null;
  if (r?.status !== 'ok') return [];
  if (r.credential.workspaceId !== null) return [r.credential.workspaceId];
  return all<{ id: number }>(deps.db,
    'SELECT workspace_id AS id FROM workspace_users WHERE user_id = ? AND removed = 0 ORDER BY workspace_id', r.user.id).map((w) => w.id);
}

// The same form with a field put before its first part.
function withField(body: ReadableStream<Uint8Array>, boundary: string, name: string, value: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)),
    async pull(controller) {
      const { done, value: chunk } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(chunk);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

export function registerSyncCompat(app: Hono, api: Api, deps: Deps) {
  // Twist uploads name no workspace, so the file goes to the caller's first. Handed to POST /api/v1/files
  // with the caller's own credential, like every other call here, so its scopes, channel list, rate limit,
  // read-only guard and audit row are that route's.
  app.post('/attachments/upload', async (c: Context) => {
    const authorization = c.req.header('authorization');
    const type = c.req.header('content-type');
    const headers = new Headers({ 'x-requested-with': BRAND.slug, [VERSION_HEADER]: LEGACY_VERSION });
    if (authorization) headers.set('authorization', authorization);
    if (type) headers.set('content-type', type);
    const boundary = multipartBoundary(type);
    const workspaceId = callerWorkspaces(deps, authorization)[0];
    const form = c.req.raw.body;
    const body = form && boundary && workspaceId !== undefined ? withField(form, boundary, 'workspaceId', String(workspaceId)) : form;
    const res = await api.request('/files', { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
    const data = (await res.json().catch(() => null)) as any;
    if (!res.ok) {
      const retryAfter = res.headers.get('retry-after');
      if (retryAfter) c.header('retry-after', retryAfter);
      return c.json({ error_code: res.status, error_string: data?.error?.message ?? data?.detail ?? res.statusText }, res.status as 400);
    }
    return c.json({ ...attachmentOut(deps.config.publicUrl, data), upload_state: 'uploaded' });
  });
}
