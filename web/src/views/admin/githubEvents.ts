import { ApiError, request } from '../../api/client.ts';
import type { Channel, Id } from '../../api/types.ts';
import { intlLocale, t } from '../../i18n/index.ts';
import { formatDay } from '../../lib/time.ts';
import { errorMessage } from '../../store/actions.ts';
import { keepReveals, keptReveals, shownSession } from '../../store/shownOnce.ts';

export const EVENT_GROUPS = ['pull_requests', 'reviews', 'issues', 'comments', 'releases', 'builds'] as const;
export type EventGroup = (typeof EVENT_GROUPS)[number];
export const DEFAULT_EVENTS: EventGroup[] = EVENT_GROUPS.filter((g) => g !== 'comments');

export type Hold = 'author_removed' | 'not_allowed' | 'not_member' | 'archived' | 'read_only' | 'secret_holder_left';
export type GithubRepo = {
  id: Id; workspaceId: Id; channelId: Id; repo: string; url: string; events: EventGroup[]; paused: boolean;
  status: 'waiting' | 'ok' | 'on_hold' | 'paused'; onHold: Hold | null; lastDeliveryAt: number | null; createdBy: Id | null; createdAt: number;
};
export type Picked = { channelId: Id; events: EventGroup[] };
export type Secrets = { payloadUrl?: string | null; secret: string | null; secretShownOnce?: true };

const base = (ws: Id) => `/workspaces/${ws}/integrations/github-events/repos`;
export const githubEventsApi = {
  list: (ws: Id) => request<{ data: GithubRepo[] }>('GET', base(ws)).then((r) => r.data),
  add: (ws: Id, input: Picked & { repo: string }) => request<GithubRepo & Secrets>('POST', base(ws), input),
  update: (ws: Id, id: Id, input: Partial<Picked & { paused: boolean }>) => request<GithubRepo>('PATCH', `${base(ws)}/${id}`, input),
  newSecret: (ws: Id, id: Id) => request<GithubRepo & Secrets>('POST', `${base(ws)}/${id}/secret`, {}),
  remove: (ws: Id, id: Id) => request<unknown>('DELETE', `${base(ws)}/${id}`),
};

// What GitHub still has to be told. `added` is a webhook that doesn't exist there yet. A null value
// was shown once already, to a request this one repeats.
export type Reveal = { id: Id; repo: string; url: string; events: EventGroup[]; added: boolean; payloadUrl: string | null; secret: string | null };

// A new secret for a repository whose webhook isn't set up yet keeps the payload URL on screen.
export function withReveal(reveals: Reveal[], r: GithubRepo & Secrets, added: boolean): Reveal[] {
  const before = reveals.find((x) => x.id === r.id);
  const next: Reveal = {
    id: r.id, repo: r.repo, url: r.url, events: r.events, added: added || !!before?.added,
    payloadUrl: r.payloadUrl ?? before?.payloadUrl ?? null, secret: r.secret,
  };
  return [next, ...reveals.filter((x) => x.id !== r.id)];
}

// Null when the person signed out while the answer was on its way.
export async function showOnce(key: string, ask: () => Promise<GithubRepo & Secrets>, added: boolean) {
  const since = shownSession();
  const answer = await ask();
  if (since !== shownSession()) return null;
  const reveals = withReveal(keptReveals(key), answer, added);
  keepReveals(key, reveals);
  const { payloadUrl: _url, secret: _secret, secretShownOnce: _once, ...repo } = answer;
  return { repo, reveals };
}

// The names GitHub's webhook form has for them, which it only shows in English.
const ON_GITHUB: Record<EventGroup, string> = {
  pull_requests: 'Pull requests', reviews: 'Pull request reviews', issues: 'Issues', comments: 'Issue comments', releases: 'Releases', builds: 'Workflow runs',
};
export const githubNames = (events: readonly EventGroup[]) => EVENT_GROUPS.filter((g) => events.includes(g)).map((g) => ON_GITHUB[g]);

const EVENT_LABEL: Record<EventGroup, () => string> = {
  pull_requests: () => t('admin.githubEvents.event.pull_requests'),
  reviews: () => t('admin.githubEvents.event.reviews'),
  issues: () => t('admin.githubEvents.event.issues'),
  comments: () => t('admin.githubEvents.event.comments'),
  releases: () => t('admin.githubEvents.event.releases'),
  builds: () => t('admin.githubEvents.event.builds'),
};
export const eventLabel = (g: EventGroup) => EVENT_LABEL[g]();

const HELD: Record<Hold, { reason: () => string; fix: () => string }> = {
  author_removed: { reason: () => t('admin.githubEvents.held.author_removed'), fix: () => t('admin.githubEvents.fix.newSecret') },
  not_allowed: { reason: () => t('admin.githubEvents.held.not_allowed'), fix: () => t('admin.githubEvents.fix.newSecret') },
  not_member: { reason: () => t('admin.githubEvents.held.not_member'), fix: () => t('admin.githubEvents.fix.newSecret') },
  archived: { reason: () => t('admin.githubEvents.held.archived'), fix: () => t('admin.githubEvents.fix.archived') },
  read_only: { reason: () => t('admin.githubEvents.held.read_only'), fix: () => t('admin.githubEvents.fix.read_only') },
  secret_holder_left: { reason: () => t('admin.githubEvents.held.secret_holder_left'), fix: () => t('admin.githubEvents.fix.newSecret') },
};

// relativeTime's "10m" reads as how long something took, so this one says "ago".
function ago(at: number, now: number = Date.now() / 1000): string {
  const diff = now - at;
  if (diff >= 2 * 86_400) return formatDay(at, { shortYear: true });
  const format = new Intl.RelativeTimeFormat(intlLocale(), { style: 'short', numeric: diff < 60 ? 'auto' : 'always' });
  if (diff >= 86_400) return format.format(-1, 'day');
  if (diff >= 3600) return format.format(-Math.floor(diff / 3600), 'hour');
  return diff >= 60 ? format.format(-Math.floor(diff / 60), 'minute') : format.format(0, 'second');
}

export function repoStatus(r: GithubRepo, now?: number): { text: string; help?: string; tone: 'ok' | 'quiet' | 'warning'; icon: string } {
  switch (r.status) {
    case 'paused': return { text: t('admin.githubEvents.paused'), tone: 'quiet', icon: 'mute' };
    case 'on_hold': return { text: HELD[r.onHold!].reason(), help: HELD[r.onHold!].fix(), tone: 'warning', icon: 'alert' };
    case 'waiting': return { text: t('admin.githubEvents.waiting'), help: t('admin.githubEvents.waitingHelp'), tone: 'quiet', icon: 'clock' };
    case 'ok': return { text: t('admin.githubEvents.working', { time: ago(r.lastDeliveryAt!, now) }), tone: 'ok', icon: 'check' };
  }
}

// An edit can leave it held, such as a move to a channel the person with the secret can't open.
export function savedMessage(r: GithubRepo, now?: number): string {
  const { text, help } = repoStatus(r, now);
  return t('admin.githubEvents.savedStatus', { status: r.status === 'on_hold' ? t('admin.githubEvents.statusHelp', { status: text, help: help! }) : text });
}

// A repository on screen that answers 404 here is nearly always one whose channel the caller can't see.
export const newSecretError = (e: unknown) =>
  e instanceof ApiError && e.status === 404 ? new ApiError(404, e.code, t('admin.githubEvents.error.noChannel')) : e;

// Null when the channel it posts to isn't one to pick from, so that another has to be.
export const editChannel = (r: GithubRepo, channels: Channel[]) => (channels.some((c) => c.id === r.channelId) ? r.channelId : null);

export const needsNewSecret = (r: GithubRepo) => r.onHold !== null && r.onHold !== 'archived' && r.onHold !== 'read_only';

export const alertsChannel = (channels: Channel[]) => channels.find((c) => c.alerts);

export function githubEventsError(e: unknown): string {
  switch (e instanceof ApiError ? e.code : '') {
    case 'github_repo_name': return t('admin.githubEvents.error.repoName');
    case 'github_events_exists': return t('admin.githubEvents.error.exists');
    case 'too_many_github_events': return t('admin.githubEvents.error.tooMany');
    case 'archived': return t('admin.githubEvents.error.archived');
    default: return errorMessage(e);
  }
}
