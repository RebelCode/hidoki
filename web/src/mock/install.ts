import { setTransport } from '../api/client.ts';
import type { Attachment } from '../api/types.ts';
import type { SocketLike } from '../realtime/client.ts';
import { setSocketFactory } from '../store/actions.ts';
import { BILLING_FIXTURES, MockServer, type BillingFixture, type Scenario } from './server.ts';

const SCENARIOS: Scenario[] = ['default', 'empty', 'error', 'slow', 'anon', 'setup'];

class MockSocket implements SocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(private readonly hub: Set<MockSocket>) {
    setTimeout(() => {
      this.readyState = 1;
      hub.add(this);
      this.onopen?.({});
    }, 150);
  }

  send(data: string): void {
    const msg = JSON.parse(data);
    if (msg.type === 'ping') this.deliver({ type: 'pong', data: {} });
  }

  deliver(ev: object): void {
    if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(ev) });
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.hub.delete(this);
    setTimeout(() => this.onclose?.({}), 0);
  }
}

export function installMock(): MockServer {
  const params = new URLSearchParams(location.search);
  const fromUrl = params.get('mock');
  if (fromUrl && SCENARIOS.includes(fromUrl as Scenario)) sessionStorage.setItem('hidoki-mock', fromUrl);
  const scenario = (sessionStorage.getItem('hidoki-mock') as Scenario | null) ?? 'default';
  const tickParam = params.get('mockTick');
  if (tickParam) sessionStorage.setItem('hidoki-mock-tick', tickParam);
  const tickSeconds = Number(sessionStorage.getItem('hidoki-mock-tick') ?? 25);

  const server = new MockServer(scenario);
  // ?mockBilling=trial_ended (or another fixture) shows a hosted billing state.
  const fixture = params.get('mockBilling') ?? sessionStorage.getItem('hidoki-mock-billing');
  if (fixture && BILLING_FIXTURES.includes(fixture as BillingFixture)) {
    sessionStorage.setItem('hidoki-mock-billing', fixture);
    server.billing = fixture as BillingFixture;
  }
  // ?mockAs=2 signs in as another seeded user (a non-admin, to see admin-only entries disabled).
  const as = Number(params.get('mockAs') ?? sessionStorage.getItem('hidoki-mock-as'));
  if (as && server.db.users.some((u) => u.id === as)) {
    sessionStorage.setItem('hidoki-mock-as', String(as));
    server.db.meId = as;
  }
  // ?mockAi=1 gives the server a model and turns the workspace's AI on, ?mockAi=off leaves it off; it
  // stays that way for the tab.
  const ai = params.get('mockAi') ?? sessionStorage.getItem('hidoki-mock-ai');
  if (ai === '1' || ai === 'off') {
    sessionStorage.setItem('hidoki-mock-ai', ai);
    server.ai = true;
    server.db.workspace.aiEnabled = ai === '1';
  }
  server.onBillingChange = (next) => sessionStorage.setItem('hidoki-mock-billing', next);
  // ?mockLatency=3000 slows every reply, to hold a loading state long enough to look at it.
  const latency = Number(params.get('mockLatency')) || (scenario === 'slow' ? 1500 : 120);
  const sockets = new Set<MockSocket>();
  server.emit = (type, data) => {
    const payload = { type, workspaceId: 1, data: structuredClone(data) };
    setTimeout(() => sockets.forEach((s) => s.deliver(payload)), 40);
  };

  setTransport({
    fetch: async (input, init) => {
      await new Promise((r) => setTimeout(r, latency));
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const photo = init.body instanceof FormData ? init.body.get('file') : null;
      if (photo instanceof File && input.endsWith('/me/avatar')) server.me().avatarUrl = URL.createObjectURL(photo);
      const res = server.handle(init.method ?? 'GET', input, body);
      return new Response(res.body === undefined ? null : JSON.stringify(structuredClone(res.body)), {
        status: res.status,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    upload: (_url, form, opts) =>
      new Promise((resolve, reject) => {
        const file = form.get('file') as File;
        if (file.size > 50 * 1024 * 1024) {
          setTimeout(() => reject(Object.assign(new Error('That file is over the 50 MB limit.'), { status: 413 })), 300);
          return;
        }
        let p = 0;
        const steps = 10;
        const timer = setInterval(() => {
          p++;
          opts.onProgress?.(p / steps);
          if (p >= steps) {
            clearInterval(timer);
            const img = file.type.startsWith('image/');
            const att: Attachment = { fileId: crypto.randomUUID(), url: URL.createObjectURL(file), fileName: file.name, mime: file.type || 'application/octet-stream', size: file.size };
            server.logoUrls.set(att.fileId!, att.url);
            if (!img) return resolve(att);
            const probe = new Image();
            probe.onload = () => resolve({ ...att, width: probe.naturalWidth, height: probe.naturalHeight });
            probe.onerror = () => resolve(att);
            probe.src = att.url;
          }
        }, Math.max(60, Math.min(250, file.size / 40000)));
        opts.signal?.addEventListener('abort', () => {
          clearInterval(timer);
          reject(new Error('Upload cancelled'));
        });
      }),
  });

  setSocketFactory(() => new MockSocket(sockets));

  const others = () => server.db.users.filter((u) => u.id !== server.db.meId && !u.bot);
  const replies = [
    'Just checked, this is fixed on staging.',
    'Agreed. Let us go with the simpler option for now.',
    'I added a note to the doc with the details.',
    'Can we pair on this tomorrow morning?',
    'Shipped. Let me know if anything looks off.',
    'Good catch, thanks for flagging it.',
  ];
  let n = 0;
  const tick = () => {
    if (!server.loggedIn || server.scenario === 'error') return;
    const u = others()[n % others().length];
    if (!u) return;
    if (n % 3 === 2 && server.db.conversations.length) {
      const c = server.db.conversations.find((x) => x.userIds.includes(u.id)) ?? server.db.conversations[0];
      server.emit('typing', { userId: c.userIds.find((x) => x !== server.db.meId), conversationId: c.id });
      setTimeout(() => server.addMessage(c, { content: replies[n % replies.length] }, c.userIds.find((x) => x !== server.db.meId) ?? u.id), 1500);
    } else {
      const pool = server.db.threads.filter((t) => t.inInbox && !t.done);
      const t = pool[n % Math.max(1, pool.length)] ?? server.db.threads[0];
      if (t) {
        server.emit('typing', { userId: u.id, threadId: t.id });
        setTimeout(() => server.addComment(t, { content: replies[n % replies.length] }, u.id), 1500);
      }
    }
    n++;
  };
  if (tickSeconds > 0) setInterval(tick, tickSeconds * 1000);

  Object.assign(window, {
    hidokiMock: {
      server,
      tick,
      dropSockets: () => [...sockets].forEach((s) => s.close()),
      scenario,
    },
  });
  return server;
}
