import { setImmediate as tick } from 'node:timers/promises';

export type Frame = { id?: string; data?: any; comment?: string };

// Reads a text/event-stream response frame by frame, the way an EventSource would.
export async function openStream(app: { request(input: string, init?: RequestInit): Response | Promise<Response> }, path: string,
  token: string, headers: Record<string, string> = {}) {
  const res = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } });
  const frames: Frame[] = [];
  let done = !res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream');
  let bytes = 0;
  let buf = '';
  const reader = done ? null : res.body!.getReader();
  const decoder = new TextDecoder();
  const fill = async () => {
    const r = await reader!.read();
    if (r.done) {
      done = true;
      return;
    }
    bytes += r.value.byteLength;
    buf += decoder.decode(r.value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const frame: Frame = {};
      for (const line of raw.split('\n')) {
        if (line.startsWith(':')) frame.comment = line.slice(1).trim();
        else if (line.startsWith('id:')) frame.id = line.slice(3).trim();
        else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
      }
      frames.push(frame);
    }
  };
  let reading: Promise<void> | null = null;
  const read = () => (reading ??= fill().finally(() => (reading = null)));
  async function next(ms = 3000): Promise<Frame | null> {
    const deadline = Date.now() + ms;
    while (!frames.length) {
      if (done) return null;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no frame within ${ms} ms`);
      await Promise.race([read(), new Promise((r) => setTimeout(r, left).unref())]);
    }
    return frames.shift()!;
  }
  // The next frame that carries an event, skipping keep-alives and cursor-only frames.
  async function event(ms = 3000): Promise<Frame | null> {
    for (;;) {
      const f = await next(ms);
      if (!f || f.data !== undefined) return f;
    }
  }
  return {
    res,
    status: res.status,
    next,
    event,
    async cancel() {
      await reader?.cancel();
      await tick();
    },
    get bytes() {
      return bytes;
    },
  };
}
