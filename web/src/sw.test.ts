import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Listener = (event: any) => void;

function boot(fetcher: (input: any, init?: any) => Promise<Response> = async () => new Response('<h1>pricing page</h1>', { headers: { 'content-type': 'text/html' } })) {
  const listeners = new Map<string, Listener>();
  const shown: { title: string; options: any }[] = [];
  const opened: string[] = [];
  const cache = new Map<string, Response>();
  const self = {
    location: { origin: 'https://app.test' },
    addEventListener: (t: string, fn: Listener) => listeners.set(t, fn),
    registration: { showNotification: async (title: string, options: any) => void shown.push({ title, options }) },
    clients: { matchAll: async () => [], openWindow: async (path: string) => void opened.push(path) },
  };
  const caches = {
    open: async () => ({
      put: async (req: Request | string, res: Response) => void cache.set(typeof req === 'string' ? req : new URL(req.url).pathname, res),
      addAll: async () => undefined,
    }),
    match: async (req: Request | string) => cache.get(typeof req === 'string' ? req : new URL(req.url).pathname),
  };
  const src = readFileSync(new URL('../sw.js', import.meta.url), 'utf8').replace('__PRECACHE__', '[]').replace('__VERSION__', '"t"');
  new Function('self', 'caches', 'fetch', 'Response', src)(self, caches, fetcher, Response);
  return { listeners, cache, shown, opened };
}

const approvalPush = {
  title: 'Docs Bot is asking for approval', body: 'Docs Bot wants to comment', url: 'https://app.test/w/1/approvals/7', tag: 'approval-7',
  category: 'APPROVAL_REQUEST', actions: [{ id: 'APPROVE', title: 'Approve' }, { id: 'DENY', title: 'Deny', destructive: true }],
  approval: { id: 7, workspaceId: 1, commandHash: 'sha256:abc', highImpact: false },
};

async function dispatch(listeners: Map<string, Listener>, type: string, event: Record<string, unknown>) {
  let done: Promise<unknown> | undefined;
  listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => { done = p; } });
  await done;
}

describe('service worker shell', () => {
  it('does not turn a navigated HTML page into the offline shell', async () => {
    const { listeners, cache } = boot();
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: { method: 'GET', url: 'https://app.test/pricing', mode: 'navigate' }, respondWith: (p: Promise<Response>) => { answer = p; } });
    await answer;
    expect(cache.has('/index.html')).toBe(false);
  });
});

describe('approval notifications', () => {
  it("shows the push's actions and keeps the approval for the click", async () => {
    const { listeners, shown } = boot();
    await dispatch(listeners, 'push', { data: { json: () => approvalPush } });
    expect(shown[0]!.options.actions).toEqual([{ action: 'APPROVE', title: 'Approve' }, { action: 'DENY', title: 'Deny' }]);
    expect(shown[0]!.options.data).toEqual({ path: '/w/1/approvals/7', approval: { id: 7, commandHash: 'sha256:abc' } });
  });

  it('shows no actions on a push without an approval', async () => {
    const { listeners, shown } = boot();
    await dispatch(listeners, 'push', { data: { json: () => ({ ...approvalPush, approval: undefined }) } });
    expect(shown[0]!.options.actions).toBeUndefined();
  });

  it('Approve posts the decision with the command hash and opens nothing when it lands', async () => {
    const calls: { url: string; init: any }[] = [];
    const { listeners, opened } = boot(async (url, init) => (calls.push({ url, init }), new Response('{}', { status: 200 })));
    const notification = { close: () => {}, data: { path: '/w/1/approvals/7', approval: { id: 7, commandHash: 'sha256:abc' } } };
    await dispatch(listeners, 'notificationclick', { action: 'APPROVE', notification });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/v1/approvals/7/decision');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers['X-Requested-With']).toBe('hidoki');
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ decision: 'approve', commandHash: 'sha256:abc', source: 'notification' });
    expect(opened).toEqual([]);
  });

  it("keeps the push's one-tap token and sends it with the decision", async () => {
    const calls: { url: string; init: any }[] = [];
    const { listeners, shown } = boot(async (url, init) => (calls.push({ url, init }), new Response('{}', { status: 200 })));
    await dispatch(listeners, 'push', { data: { json: () => ({ ...approvalPush, approval: { ...approvalPush.approval, oneTapToken: 'tok.sig' } }) } });
    const notification = { close: () => {}, data: shown[0]!.options.data };
    await dispatch(listeners, 'notificationclick', { action: 'APPROVE', notification });
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ decision: 'approve', commandHash: 'sha256:abc', source: 'notification', token: 'tok.sig' });
  });

  it('opens the card when the server refuses the decision (a session older than 10 minutes)', async () => {
    const { listeners, opened } = boot(async () => new Response(JSON.stringify({ code: 'reauth_required' }), { status: 403 }));
    const notification = { close: () => {}, data: { path: '/w/1/approvals/7', approval: { id: 7, commandHash: 'sha256:abc' } } };
    await dispatch(listeners, 'notificationclick', { action: 'DENY', notification });
    expect(opened).toEqual(['/w/1/approvals/7']);
  });

  it('Review, or a plain click, opens the card without deciding', async () => {
    let fetched = 0;
    const { listeners, opened } = boot(async () => (fetched++, new Response('{}')));
    const notification = { close: () => {}, data: { path: '/w/1/approvals/7', approval: { id: 7, commandHash: 'sha256:abc' } } };
    await dispatch(listeners, 'notificationclick', { action: 'REVIEW', notification });
    await dispatch(listeners, 'notificationclick', { action: '', notification });
    expect(fetched).toBe(0);
    expect(opened).toEqual(['/w/1/approvals/7', '/w/1/approvals/7']);
  });
});
