import { TwistHttpError, type TwistClient } from './client.ts';

type Row = Record<string, any>;

const THREAD_LINK = /twist\.com\/a\/(\d+)\/(?:ch\/(\d+)\/t\/(\d+)|inbox\/t\/(\d+))|twist-thread:\/\/(\d+)/g;
const GONE = new Set([400, 403, 404, 410]);

// Threads mentioned anywhere in an export: in the inbox, the unread list or a link in a post.
export class ThreadRefs {
  private readonly refs = new Map<string, { id: number; channelId?: number }>();

  add(id: unknown, channelId?: unknown): void {
    if (!Number.isSafeInteger(id)) return;
    this.refs.set(id + '/' + channelId, { id: id as number, ...(typeof channelId === 'number' ? { channelId } : {}) });
  }

  addLinks(rows: Row[], workspaceId: number): void {
    for (const [, ws, channel, thread, inboxThread, scheme] of JSON.stringify(rows).matchAll(THREAD_LINK)) {
      if (ws === undefined || Number(ws) === workspaceId) this.add(Number(thread ?? inboxThread ?? scheme), channel && Number(channel));
    }
  }

  take(): { id: number; channelId?: number }[] {
    const all = [...this.refs.values()];
    this.refs.clear();
    return all;
  }
}

// Twist gives no count of the threads in a channel, but one mentioned elsewhere that's missing from
// its channel's list is either deleted or left out of the list. One fetch each tells which. load saves
// a found thread's comments and adds the threads they mention to refs.
export async function findUnlisted(client: TwistClient, o: { startedAt: number; channels: Set<number>; listed: Set<number>; refs: ThreadRefs; load: (thread: Row) => Promise<void> }): Promise<{ found: Row[]; unchecked: number }> {
  const seen = new Set(o.listed);
  const found: Row[] = [];
  let unchecked = 0;
  for (let refs = o.refs.take(); refs.length; refs = o.refs.take()) {
    await Promise.all(refs.map(async ({ id, channelId }) => {
      if (seen.has(id) || (channelId !== undefined && !o.channels.has(channelId))) return;
      seen.add(id);
      let thread: Row;
      try {
        thread = await client.get<Row>('threads/getone', { id });
      } catch (err) {
        if (!(err instanceof TwistHttpError)) throw err;
        if (!GONE.has(err.status)) unchecked++;
        return;
      }
      // One posted since the listing started isn't left out; the next run lists it.
      if (thread?.posted_ts >= o.startedAt) return;
      if (thread?.id !== id || thread.deleted || !o.channels.has(thread.channel_id)) return;
      found.push({ ...thread, unlisted: true });
      await o.load(thread);
    }));
  }
  return { found, unchecked };
}

export function unlistedByChannel(found: Row[]): Map<number, Row[]> {
  const byChannel = new Map<number, Row[]>();
  for (const t of found) byChannel.set(t.channel_id, [...(byChannel.get(t.channel_id) ?? []), t]);
  return byChannel;
}

export const unlistedReason = (n: number) => n + (n === 1 ? ' thread exists' : ' threads exist') + " in Twist but not in this channel's list";
