import type { MiddlewareHandler } from 'hono';
import type { Config } from './config.ts';
import { HttpError } from './errors.ts';
import { AVATAR_MAX } from './services/avatar-clean.ts';
import { MULTIPART_OVERHEAD } from './upload.ts';

// Far above any JSON body a route accepts (a 100,000-character comment fully \u-escaped is ~600 KB).
export const BODY_LIMIT = 1024 * 1024;
// GitHub's webhook deliveries. The token in the path differs for each.
export const GITHUB_BODY_LIMIT = 2 * 1024 * 1024;
const GITHUB_HOOK = /^\/api\/v1\/hooks\/github\/[^/]+$/;

const tooLarge = () => new HttpError(413, 'too_large', 'Payload is too large');

// Uploads and inbound mail stream to disk and check their own size as they go, so they get a
// ceiling of their own size rather than the JSON cap.
function ownLimits(config: Config): Map<string, number> {
  const upload = config.maxUploadBytes + MULTIPART_OVERHEAD;
  return new Map([
    ['POST /api/v1/files', upload],
    ['PUT /api/v1/me/avatar', AVATAR_MAX + MULTIPART_OVERHEAD],
    ['POST /api/v1/inbound/email', config.inboundEmailMaxBytes],
    ['POST /api/v3/attachments/upload', upload],
    ['POST /api/v4/attachments/upload', upload],
  ]);
}

// Errors the read once more than max bytes have come through, without holding any of them.
function counted(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  let size = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > max) controller.error(tooLarge());
      else controller.enqueue(chunk);
    },
  }));
}

// Every request body is capped while it's read, before anything parses it, charges it to a rate
// limit or hashes a password in it. A declared Content-Length is checked up front (Node holds the
// body to it); a streamed body is read here, up to the cap, so the route gets it whole or not at all.
// Routes with their own larger limit get a counting stream instead, so an upload still streams.
export function bodyLimit(config: Config): MiddlewareHandler {
  const own = ownLimits(config);
  return async (c, next) => {
    const body = c.req.raw.body;
    if (!body) return next();
    const routeMax = own.get(`${c.req.method} ${c.req.path}`) ?? (c.req.method === 'POST' && GITHUB_HOOK.test(c.req.path) ? GITHUB_BODY_LIMIT : undefined);
    const max = routeMax ?? BODY_LIMIT;
    const declared = c.req.header('content-length');
    if (declared !== undefined && !c.req.header('transfer-encoding')) {
      if (!(Number(declared) <= max)) throw tooLarge();
      return next();
    }
    if (routeMax !== undefined) {
      c.req.raw = new Request(c.req.raw, { body: counted(body, max), duplex: 'half' } as RequestInit);
      return next();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
    c.req.raw = new Request(c.req.raw, { body: Buffer.concat(chunks) });
    return next();
  };
}
