export type FieldError = { pointer: string; detail: string; code: string; location?: 'query' | 'path' };

// A failed request. Switch on `code`, which never changes; `detail` is for people.
export class HidokiError extends Error {
  status: number;
  code: string;
  type: string | null;
  title: string | null;
  requestId: string | null;
  retryable: boolean;
  errors: FieldError[];
  retryAfterMs: number | null;
  problem: Record<string, unknown> | null;

  constructor(status: number, init: { code?: string; type?: string | null; title?: string | null; detail?: string; requestId?: string | null; retryable?: boolean; errors?: FieldError[]; retryAfterMs?: number | null; problem?: Record<string, unknown> | null }) {
    super(init.detail ?? init.title ?? `HTTP ${status}`);
    this.name = 'HidokiError';
    this.status = status;
    this.code = init.code ?? 'unknown';
    this.type = init.type ?? null;
    this.title = init.title ?? null;
    this.requestId = init.requestId ?? null;
    this.retryable = init.retryable ?? false;
    this.errors = init.errors ?? [];
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.problem = init.problem ?? null;
  }
}

export function retryAfterMs(res: Response, now = Date.now()): number | null {
  const v = res.headers.get('retry-after');
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// application/problem+json first; the pre-versioned { error: { code, message } } shape and plain
// text still turn into a HidokiError, so callers see one error type.
export async function errorFrom(res: Response): Promise<HidokiError> {
  const text = await res.text().catch(() => '');
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const after = retryAfterMs(res);
  if (body && typeof body === 'object' && typeof body.type === 'string' && typeof body.status === 'number') {
    return new HidokiError(res.status, {
      code: body.code, type: body.type, title: body.title, detail: body.detail, requestId: body.requestId ?? null,
      retryable: body.retryable === true, errors: Array.isArray(body.errors) ? body.errors : [], retryAfterMs: after, problem: body,
    });
  }
  if (body?.error && typeof body.error === 'object') {
    return new HidokiError(res.status, { code: body.error.code, detail: body.error.message, retryable: res.status === 429 || res.status >= 500, retryAfterMs: after });
  }
  return new HidokiError(res.status, { detail: text.slice(0, 200) || res.statusText, retryable: res.status === 429 || res.status >= 500, retryAfterMs: after });
}
