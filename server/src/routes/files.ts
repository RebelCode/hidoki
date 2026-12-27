import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { channelFenced } from '../auth/credentials.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { requireUser } from '../http.ts';
import { requireRole } from '../permissions.ts';
import { canReadFile, filePath, getFile, INLINE_MIMES, quotaBudget, storeUpload } from '../services/files.ts';
import { attachmentJson } from '../services/serialize.ts';
import { MULTIPART_OVERHEAD, readUpload } from '../upload.ts';
import { AVATAR_SIZE, avatarVariant, isAvatarFile } from '../services/avatar-variant.ts';

// A file's details without its bytes. A channel-limited credential gets none: a file isn't tied to
// one channel, and its refs can sit in conversations the credential can't reach.
export const fileOperations: RouteEntry[] = [...legacyForPlainSessions([defineRoute({
  operationId: 'downloadFile',
  method: 'GET',
  path: '/files/:id/:name',
  summary: "Download a file's bytes",
  tags: ['files'],
  scopes: ['files:read'],
  params: z.object({ id: z.string().min(1).max(64), name: z.string() }),
  query: z.object({ w: z.string().optional() }),
  handler: async (ctx) => {
    const { c, deps } = ctx;
    const f = getFile(deps.db, ctx.input.params.id);
    if (!f || !canReadFile(deps.db, ctx.user!.id, f) || (ctx.credential && channelFenced(ctx.credential))) throw notFound('File not found');
    ctx.authorize({ type: 'file', workspaceId: f.workspace_id });
    // Only the avatar size is offered. A file id is one upload, so its small copy never changes and
    // the URL a new avatar gets is a new id.
    const small = ctx.input.query.w === String(AVATAR_SIZE) && isAvatarFile(deps.db, f.id);
    const smallEtag = `"${f.sha256}-${AVATAR_SIZE}"`;
    const etag = `"${f.sha256}"`;
    const cacheHeaders = {
      'cache-control': 'private, no-cache',
      etag,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    };
    if (c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers: cacheHeaders });
    if (small && c.req.header('if-none-match') === smallEtag) {
      return new Response(null, { status: 304, headers: { ...cacheHeaders, 'cache-control': 'private, max-age=31536000, immutable', etag: smallEtag } });
    }
    const variant = small ? await avatarVariant(deps.config, deps.db, f) : null;
    const vinfo = variant ? await stat(variant).catch(() => null) : null;
    if (variant && vinfo) {
      // The copy is one upload's bytes, so it can be cached for good; the original never gets this.
      return new Response(Readable.toWeb(createReadStream(variant)) as ReadableStream, {
        headers: { ...cacheHeaders, 'cache-control': 'private, max-age=31536000, immutable', etag: smallEtag, 'content-type': 'image/webp', 'content-length': String(vinfo.size), 'content-disposition': "inline; filename*=UTF-8''avatar.webp" },
      });
    }
    const abs = filePath(deps.config, f);
    const info = await stat(abs).catch(() => null);
    if (!info) throw notFound('File not found');
    // Rows from before the type was sniffed can carry any case or an unproven image type.
    const mime = f.mime.toLowerCase();
    const inline = INLINE_MIMES.has(mime) && f.width !== null;
    const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.file_name)}`;
    return new Response(Readable.toWeb(createReadStream(abs)) as ReadableStream, {
      headers: {
        'content-type': inline ? mime : mime.startsWith('text/') || mime.includes('html') || mime.includes('xml') ? 'application/octet-stream' : mime,
        'content-length': String(info.size),
        'content-disposition': disposition,
        ...cacheHeaders,
      },
    });
  },
})]), defineRoute({
  operationId: 'getFile',
  method: 'GET',
  path: '/files/:id',
  summary: "Get a file's name, type, size and download link",
  tags: ['files'],
  mcp: true,
  scopes: ['files:read'],
  params: z.object({ id: z.string().min(1).max(64) }),
  responses: { 200: z.looseObject({ object: z.literal('file'), fileId: z.string(), url: z.string(), fileName: z.string(), mime: z.string(), size: z.number() }) },
  handler: (ctx) => {
    const { db } = ctx.deps;
    const f = getFile(db, ctx.input.params.id);
    if (!f || !canReadFile(db, ctx.user!.id, f) || (ctx.credential && channelFenced(ctx.credential))) throw notFound('File not found');
    ctx.authorize({ type: 'file', workspaceId: f.workspace_id });
    return { body: { object: 'file', ...attachmentJson(f) } };
  },
})];


export const uploadOperations: RouteEntry[] = legacyForPlainSessions([defineRoute({
  operationId: 'uploadFile',
  method: 'POST',
  path: '/files',
  summary: 'Upload a file as multipart form data: workspaceId first, then file',
  tags: ['files'],
  scopes: ['files:write'],
  handler: async (ctx) => {
    const { c, deps } = ctx;
    const { db, config } = deps;
    const user = requireUser(c);
    // An upload isn't tied to a channel, so a credential fenced into channels can't make one, as it
    // can't read one back.
    if (ctx.credential && channelFenced(ctx.credential)) throw new HttpError(403, 'forbidden', "A channel-limited credential can't upload files");
    const release = await deps.uploadSlots.acquire();
    if (!release) throw new HttpError(429, 'rate_limited', 'Too many uploads in progress, try again shortly');
    try {
      let workspaceId = 0;
      const budget = (fields: Record<string, string>) => {
        const named = Number(fields.workspaceId);
        if (!Number.isSafeInteger(named) || named <= 0) throw badRequest('Send workspaceId before the file', 'invalid_body');
        requireRole(db, named, user.id);
        ctx.authorize({ type: 'workspace', id: named, workspaceId: named });
        deps.billing?.assertWritable(named);
        workspaceId = named;
        return quotaBudget(db, config.workspaceQuotaBytes, named);
      };
      const form = await readUpload(c, { maxBytes: config.maxUploadBytes + MULTIPART_OVERHEAD, dataDir: config.dataDir, budget });
      try {
        const upload = form.file;
        if (!upload) throw badRequest('Missing file');
        if (upload.size > config.maxUploadBytes) throw new HttpError(413, 'too_large', 'File is too large');
        // Twist's clients name the file in a field of its own.
        const row = await storeUpload(db, config, { workspaceId, uploader: user.id, fileName: form.fields.file_name || upload.name, mime: upload.type, file: upload,
          write: (fn) => ctx.mutate({ type: 'file', workspaceId }, fn) });
        return { status: 201, body: attachmentJson(row) };
      } finally {
        await form.discard();
      }
    } finally {
      release();
    }
  },
})]);
