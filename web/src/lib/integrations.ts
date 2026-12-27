import { useEffect, useState } from 'react';
import { request } from '../api/client.ts';
import type { Id } from '../api/types.ts';

// GitHub and Notion through the workspace's connections (server/src/routes/integrations.ts). The
// server holds the tokens; nothing here ever sees one after it's typed into the connect form.

export type Provider = 'github' | 'notion';
export type Connection = { provider: Provider; connected: boolean; account: string | null; connectedAt: number | null };
export type Repo = { fullName: string; private: boolean };
export type IssueDraft = { title: string; body: string; drafted: 'model' | 'text'; note: string | null };
export type IssueLink = { id: Id; threadId: Id; commentId: Id | null; repo: string; number: number; url: string; title: string; state: 'open' | 'closed'; stateReason: string | null; createdAt?: number };
// A Notion page saved from a thread, from its NOTION_SAVED line (GET /threads/:id/notion-pages).
export type NotionPageLink = { commentId: Id; url: string; title: string; destination: string | null; savedBy: Id | null; savedAt: number };
export type NotionDestination = { kind: 'page' | 'data_source'; id: string; title: string };
export type ChannelDestination = NotionDestination & { channelId: Id };
export type NotionSaved = { url: string; title: string; drafted: 'model' | 'text'; note: string | null };

type List<T> = { data: T[] };

export const integrationsApi = {
  list: (ws: Id) => request<List<Connection>>('GET', `/workspaces/${ws}/integrations`).then((r) => r.data),
  connect: (ws: Id, provider: Provider, token: string) => request<Connection>('PUT', `/workspaces/${ws}/integrations/${provider}`, { token }),
  disconnect: (ws: Id, provider: Provider) => request<Connection>('DELETE', `/workspaces/${ws}/integrations/${provider}`),
  repos: (ws: Id) => request<List<Repo>>('GET', `/workspaces/${ws}/integrations/github/repos`).then((r) => r.data),
  draftIssue: (threadId: Id, commentId: Id | null) => request<IssueDraft>('POST', `/threads/${threadId}/github-issues/draft`, { commentId }),
  createIssue: (threadId: Id, input: { repo: string; title: string; body: string; commentId: Id | null }) =>
    request<IssueLink>('POST', `/threads/${threadId}/github-issues`, input),
  issues: (threadId: Id) => request<List<IssueLink>>('GET', `/threads/${threadId}/github-issues`).then((r) => r.data),
  notionDestinations: (ws: Id) => request<List<NotionDestination>>('GET', `/workspaces/${ws}/integrations/notion/destinations`).then((r) => r.data),
  channelDestinations: (ws: Id) => request<List<ChannelDestination>>('GET', `/workspaces/${ws}/integrations/notion/channels`).then((r) => r.data),
  setDestination: (channelId: Id, d: NotionDestination) => request<ChannelDestination>('PUT', `/channels/${channelId}/notion-destination`, { kind: d.kind, id: d.id }),
  clearDestination: (channelId: Id) => request<unknown>('DELETE', `/channels/${channelId}/notion-destination`),
  saveToNotion: (threadId: Id) => request<NotionSaved>('POST', `/threads/${threadId}/notion`),
  notionPages: (threadId: Id) => request<List<NotionPageLink>>('GET', `/threads/${threadId}/notion-pages`).then((r) => r.data),
};

// What the thread menus offer: Create GitHub issue when GitHub is connected, Save to Notion when
// the channel has a destination. Read once per workspace and refreshed when an admin changes it.
type Available = { github: boolean; notionChannels: Map<Id, string> };
const cache = new Map<Id, Promise<Available>>();
const listeners = new Set<() => void>();

function load(ws: Id): Promise<Available> {
  let p = cache.get(ws);
  if (!p) {
    p = Promise.all([integrationsApi.list(ws), integrationsApi.channelDestinations(ws)]).then(
      ([list, dests]) => ({
        github: list.some((c) => c.provider === 'github' && c.connected),
        notionChannels: new Map(list.some((c) => c.provider === 'notion' && c.connected) ? dests.map((d) => [d.channelId, d.title] as const) : []),
      }),
      () => ({ github: false, notionChannels: new Map<Id, string>() }),
    );
    cache.set(ws, p);
  }
  return p;
}

export function forgetAvailable(ws: Id): void {
  cache.delete(ws);
  for (const l of listeners) l();
}

export function useAvailable(ws: Id | null | undefined): Available {
  const [value, setValue] = useState<Available>({ github: false, notionChannels: new Map() });
  const [round, setRound] = useState(0);
  useEffect(() => {
    const bump = () => setRound((n) => n + 1);
    listeners.add(bump);
    return () => void listeners.delete(bump);
  }, []);
  useEffect(() => {
    if (!ws) return;
    let live = true;
    void load(ws).then((v) => live && setValue(v));
    return () => {
      live = false;
    };
  }, [ws, round]);
  return value;
}

export type Loaded<T> = { data: T[]; status: 'loading' | 'ready' | 'error'; retry: () => void };

// A list read for a thread, again when `version` moves (a new line in the thread says there's more),
// with its state so a panel can say Loading… or offer Try again. What was read stays on a retry.
function useThreadList<T>(threadId: Id, version: number, read: (threadId: Id) => Promise<T[]>): Loaded<T> {
  const [state, setState] = useState<{ key: Id; data: T[]; status: Loaded<T>['status'] }>({ key: threadId, data: [], status: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => (s.key === threadId ? { ...s, status: s.status === 'ready' ? 'ready' : 'loading' } : { key: threadId, data: [], status: 'loading' }));
    read(threadId).then(
      (data) => live && setState({ key: threadId, data, status: 'ready' }),
      () => live && setState((s) => ({ key: threadId, data: s.key === threadId ? s.data : [], status: s.key === threadId && s.status === 'ready' ? 'ready' : 'error' })),
    );
    return () => {
      live = false;
    };
  }, [threadId, version, round, read]);
  const current = state.key === threadId ? state : { data: [] as T[], status: 'loading' as const };
  return { data: current.data, status: current.status, retry: () => setRound((n) => n + 1) };
}

// A thread's issues with their state, read when the thread opens and again when a new reference lands.
export function useThreadIssueList(threadId: Id, version: number): Loaded<IssueLink> {
  return useThreadList(threadId, version, integrationsApi.issues);
}

export function useThreadIssues(threadId: Id, version: number): IssueLink[] {
  return useThreadIssueList(threadId, version).data;
}

// The Notion pages saved from a thread, read again when a new save lands in it.
export function useThreadNotionPages(threadId: Id, version: number): Loaded<NotionPageLink> {
  return useThreadList(threadId, version, integrationsApi.notionPages);
}
