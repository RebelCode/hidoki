import type { Attachment, BillingInfo, Channel, Comment, Conversation, FollowUp, FollowUpTargetType, LinkPreview, Message, Part, Poll, PollInput, PostInput, Reactions, RecurrenceRule, RecurringThread, SavedItem, ScheduledPost, Thread, ThreadTemplate } from '../api/types.ts';
import { deviceZone } from '../lib/laterTimes.ts';
import { EVENT_GROUPS, type GithubRepo as ListedRepo } from '../views/admin/githubEvents.ts';
import { fillDate, nextOccurrence } from '../lib/recurrence.ts';
import { mentionedUserIds, toPlainText } from '../lib/mentions.ts';
import { showsUnread } from '../lib/unread.ts';
import { createSeed, type MockDb } from './seed.ts';

export type BillingFixture = 'off' | 'trialing' | 'trial_ended' | 'active' | 'past_due' | 'canceled' | 'no_plan';

export const BILLING_FIXTURES: BillingFixture[] = ['off', 'trialing', 'trial_ended', 'active', 'past_due', 'canceled', 'no_plan'];

export type Scenario = 'default' | 'empty' | 'error' | 'slow' | 'anon' | 'setup';

export interface MockResponse {
  status: number;
  body?: unknown;
}

type Emit = (type: string, data: unknown) => void;
type GithubRepo = ListedRepo & { object: 'github_event_repo' };
// The hold is kept apart from what's said of it, and pingAt is when a new one is first heard from.
type MockRepo = GithubRepo & { hold: GithubRepo['onHold']; pingAt?: number };

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const BLOCKED_WHEN_READ_ONLY = [
  /^\/channels\/\d+\/threads$/,
  /^\/threads\/\d+\/comments$/,
  /^\/conversations\/\d+\/messages$/,
  /^\/(comments|messages)\/\d+$/,
  /^\/reactions$/,
  /^\/files$/,
  /^\/workspaces\/\d+\/(channels|conversations|invites|groups|import\/.*)$/,
  /^\/groups\/\d+(\/.*)?$/,
  /^\/channels\/\d+(\/members)?$/,
];

const now = () => Math.floor(Date.now() / 1000);

// The server derives kind from the member count; the mock does the same so the demo matches.
const withKind = (c: Conversation): Conversation => {
  c.kind = c.userIds.length <= 1 ? 'self' : c.userIds.length === 2 ? 'direct' : 'group';
  return c;
};

// Link previews without a network: known demo pages, else a title made from the URL. Private and
// local hosts get none, as on the server.
const MOCK_PAGES: Record<string, Omit<LinkPreview, 'url'>> = {
  'https://docs.acme.com/design/notification-settings': { title: 'Notification settings: design spec', siteName: 'Acme Docs', description: 'Per-channel defaults, snooze and the weekly digest, with mockups for desktop and phone.', imageUrl: '/icon-192.png' },
  'https://example.com/report': { title: 'Q3 numbers', siteName: 'Example Analytics', description: 'Weekly active teams, retention and support volume.', imageUrl: null },
  'https://example.com/dashboard': { title: 'Ops dashboard', siteName: 'Example', description: 'Uptime, error budget and deploys for the last 30 days.', imageUrl: null },
};

export function mockFirstLink(content: string): string | null {
  const text = content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ').split('\n').filter((l) => !l.trimStart().startsWith('>')).join('\n');
  for (const m of text.matchAll(/(!?)\[[^\]]*\]\(([^)\s]+)\)|(https?:\/\/[^\s<>"'`]+)/g)) {
    if (m[1] === '!') continue;
    const url = m[2] ?? m[3]!.replace(/[.,;:!?'")\]]+$/, '');
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol) || /(^localhost$|\.internal$|^127\.|^10\.|^192\.168\.)/.test(u.hostname)) continue;
      if (typeof location !== 'undefined' && u.origin === location.origin) continue;
      return url;
    } catch {
      continue;
    }
  }
  return null;
}

export function mockPreview(url: string): LinkPreview {
  const known = MOCK_PAGES[url];
  if (known) return { url, ...known };
  const u = new URL(url);
  const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
  const words = decodeURIComponent(last).replace(/[-_]+/g, ' ').replace(/\.\w+$/, '').trim();
  const site = u.hostname.replace(/^www\./, '');
  return { url, title: words ? words[0]!.toUpperCase() + words.slice(1) : site, siteName: site, description: null, imageUrl: null };
}

type PreviewPost = { content: string; linkPreview?: LinkPreview | null; systemMessage?: unknown };

export class MockServer {
  db: MockDb;
  loggedIn: boolean;
  needsSetup: boolean;
  emailTokens = new Map<string, string>();
  emit: Emit = () => {};
  billing: BillingFixture = 'off';
  onBillingChange: (fixture: BillingFixture) => void = () => {};
  private failedOnce = new Set<string>();
  // Extra emails join only once the confirmation link is opened, so an added one waits here.
  extraEmails: { id: number; email: string; addedAt: number }[] = [{ id: 1, email: 'alex@home.example.com', addedAt: 1_700_000_000 }];
  pendingEmails: string[] = [];
  logins = [{ provider: 'google', email: 'alex@example.com', connectedAt: 1_700_000_000, lastUsedAt: 1_700_000_000 }];
  // Uploaded logo files by id, so the mock can answer with the image the admin picked.
  logoUrls = new Map<string, string>();
  invites: { id: number; workspaceId: number; email: string; role: 'USER' | 'ADMIN' | 'GUEST'; invitedBy: number | null; createdAt: number; expiresAt: number; channelIds: number[] }[] = [
    { id: 1, workspaceId: 1, email: 'jordan@example.com', role: 'USER', invitedBy: 1, createdAt: 1_700_000_000, expiresAt: 4_000_000_000, channelIds: [1, 2] },
    { id: 2, workspaceId: 1, email: 'client@example.com', role: 'GUEST', invitedBy: 1, createdAt: 1_700_000_000, expiresAt: 4_000_000_000, channelIds: [3] },
  ];
  inviteLink: string | null = 'http://localhost/join/q3Vn0cT8mZb2LkR7xYw5HeA1dPfG9uJ4';
  private notificationSettings = { desktop: 'all', mobile: 'all', email: 'none', mobileDelay: 0 };
  // Send later: scheduled posts, sent by sweepScheduled when one is due.
  scheduled: ScheduledPost[] = [];
  // Polls: the shared poll and each person's choices.
  polls = new Map<number, Poll>();
  pollVotes = new Map<number, Map<number, number[]>>();
  // Thread templates and recurring threads, posted by sweepRecurring when one is due.
  templates: ThreadTemplate[] = [];
  recurring: RecurringThread[] = [];
  // Follow-ups, as the server keeps them (overdue and dueToday worked out on this device).
  followUps: FollowUp[] = [];
  githubRepos: MockRepo[] = [];
  // The AI is on (capabilities.butler): ?mockAi=1.
  ai = false;

  constructor(readonly scenario: Scenario = 'default') {
    this.db = createSeed({ empty: scenario === 'empty' || scenario === 'setup' });
    this.loggedIn = scenario !== 'anon' && scenario !== 'setup';
    this.needsSetup = scenario === 'setup';
    for (const post of [...this.db.threads, ...this.db.comments, ...this.db.messages] as PreviewPost[]) this.settlePreview(post);
    if (scenario === 'default') {
      this.seedScheduled();
      this.seedSaved();
      this.seedPolls();
      this.seedRecurring();
      this.seedFollowUps();
      this.seedGithubRepos();
    }
  }

  private seedGithubRepos(): void {
    const at = now();
    const repo = (id: number, name: string, channelId: number, over: Partial<MockRepo>): MockRepo => ({
      object: 'github_event_repo', id, workspaceId: 1, channelId, repo: name, url: 'https://github.com/' + name, events: ['pull_requests', 'reviews', 'issues', 'releases', 'builds'],
      paused: false, status: 'ok', onHold: null, hold: null, lastDeliveryAt: at - 600, createdBy: 1, createdAt: at - 86_400, ...over,
    });
    this.githubRepos = [
      repo(1, 'acme/api', 6, {}),
      repo(2, 'acme/mobile', 2, { lastDeliveryAt: null }),
      repo(3, 'acme/website', 2, { hold: 'secret_holder_left', events: ['releases'] }),
    ];
  }

  private githubEventRoute(method: string, path: string, b: Record<string, unknown>): unknown {
    const found = /^\/workspaces\/(\d+)\/integrations\/github-events\/repos(?:\/(\d+)(\/secret)?)?$/.exec(path);
    if (!found) return undefined;
    const [, ws, id, secret] = found;
    const me = this.me();
    const own = (r: GithubRepo) => r.workspaceId === Number(ws) && (me.role === 'ADMIN' || r.createdBy === me.id);
    const mayInstall = () => {
      if (me.role !== 'ADMIN' && (this.db.workspace as { preventIntegrations?: boolean }).preventIntegrations) throw new HttpError(403, 'forbidden', 'Admins only');
    };
    const visible = (channelId: number) => {
      const c = this.db.channels.find((x) => x.id === channelId);
      if (!c || (!c.public && !c.isMember)) throw new HttpError(404, 'not_found', 'Not found');
      return c;
    };
    const open = (channelId: number) => {
      if (visible(channelId).archived) throw new HttpError(409, 'archived', 'This channel is archived');
    };
    const free = (channelId: number, repo: string, but?: number) => {
      if (this.githubRepos.some((r) => r.id !== but && r.channelId === channelId && r.repo.toLowerCase() === repo.toLowerCase())) {
        throw new HttpError(409, 'github_events_exists', 'This repository already posts to that channel');
      }
    };
    const groups = (picked: unknown) => {
      const events = EVENT_GROUPS.filter((g) => (picked as string[]).includes(g));
      if (!events.length) throw new HttpError(422, 'validation_error', 'Pick something to post');
      return events;
    };
    const token = () => crypto.randomUUID().replaceAll('-', '');
    // What the API says of one: a paused repository isn't held, and a new one hears GitHub's ping a few seconds in.
    const json = ({ hold, pingAt, ...r }: MockRepo): GithubRepo => {
      const lastDeliveryAt = r.lastDeliveryAt ?? (pingAt !== undefined && now() >= pingAt ? pingAt : null);
      const onHold = r.paused ? null : hold;
      return { ...r, lastDeliveryAt, onHold, status: r.paused ? 'paused' : onHold ? 'on_hold' : lastDeliveryAt === null ? 'waiting' : 'ok' };
    };
    if (!id) {
      if (method === 'GET') return { object: 'list', data: structuredClone(this.githubRepos.filter(own).map(json)), nextCursor: null };
      mayInstall();
      const channelId = Number(b.channelId);
      open(channelId);
      // As repoFrom in the server reads it.
      const text = String(b.repo).trim();
      const name = (/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+\/[^/?#]+)/i.exec(text)?.[1] ?? text).replace(/\.git$/i, '');
      if (!/^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/.test(name)) throw new HttpError(400, 'github_repo_name', 'Enter the repository as owner/name, or paste its address on GitHub');
      if (this.githubRepos.filter((r) => r.workspaceId === Number(ws)).length >= 50) throw new HttpError(409, 'too_many_github_events', 'A workspace can follow up to 50 repositories');
      free(channelId, name);
      const added: MockRepo = {
        object: 'github_event_repo', id: Math.max(0, ...this.githubRepos.map((r) => r.id)) + 1, workspaceId: Number(ws), channelId, repo: name, url: 'https://github.com/' + name,
        events: groups(b.events ?? EVENT_GROUPS.filter((g) => g !== 'comments')), paused: false, status: 'waiting', onHold: null, hold: null,
        lastDeliveryAt: null, createdBy: me.id, createdAt: now(), pingAt: now() + 8,
      };
      this.githubRepos.push(added);
      return { ...json(added), payloadUrl: 'https://chat.example.com/api/v1/hooks/github/' + token(), secret: token() };
    }
    if (method !== 'DELETE') mayInstall();
    const repo = this.githubRepos.find((r) => r.id === Number(id) && own(r));
    if (!repo) throw new HttpError(404, 'not_found', 'Not found');
    if (secret) {
      visible(repo.channelId);
      // Whoever makes it vouches for the posts, which clears every hold that is about a person.
      if (repo.hold !== 'archived' && repo.hold !== 'read_only') repo.hold = null;
      repo.createdBy = me.id;
      return { ...json(repo), secret: token() };
    }
    if (method === 'DELETE') {
      this.githubRepos = this.githubRepos.filter((r) => r !== repo);
      return { ok: true };
    }
    const channelId = b.channelId === undefined ? repo.channelId : Number(b.channelId);
    const paused = (b.paused as boolean | undefined) ?? repo.paused;
    if (!paused || b.channelId !== undefined) open(channelId);
    if (channelId !== repo.channelId) free(channelId, repo.repo, repo.id);
    if (repo.hold === 'archived' && channelId !== repo.channelId) repo.hold = null;
    Object.assign(repo, { channelId, paused, events: b.events === undefined ? repo.events : groups(b.events) });
    // Left unpaused, it posts for whoever changed it, though the secret stays with who was shown it.
    if (!paused) {
      repo.createdBy = me.id;
      if (repo.hold === 'author_removed' || repo.hold === 'not_allowed' || repo.hold === 'not_member') repo.hold = null;
    }
    return json(repo);
  }

  // Removed previews, by post, so Undo can bring them back.
  private removedPreviews = new Map<string, LinkPreview>();

  // Like the server: the first link's preview, or none once the link is edited away.
  private settlePreview(post: PreviewPost): boolean {
    const url = post.systemMessage ? null : mockFirstLink(post.content ?? '');
    const before = post.linkPreview ?? null;
    if (!url) post.linkPreview = null;
    else if (before?.url !== url) post.linkPreview = mockPreview(url);
    return (post.linkPreview ?? null) !== before;
  }

  // The server fetches previews off the request and sends an update a moment later.
  private previewLater(post: PreviewPost, type: 'thread.updated' | 'comment.updated' | 'message.updated', view: () => unknown): void {
    setTimeout(() => {
      if (this.db.workspace.linkPreviews === false) return;
      if (this.settlePreview(post)) this.emit(type, view());
    }, 700);
  }

  // Saved as a Later list: Later details by "type:id". A thread is saved while it's starred.
  saved = new Map<string, Omit<SavedItem, 'thread' | 'comment' | 'message' | 'conversation'>>();

  private seedSaved(): void {
    const nowS = now();
    const day = (n: number) => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      d.setHours(23, 59, 0, 0);
      return Math.floor(d.getTime() / 1000);
    };
    const base = { state: 'open' as const, dueAt: null, remindAt: null, remindedAt: null, completedAt: null, conversationId: null };
    const c = this.db.comments.find((x) => !x.deleted && !x.systemMessage && x.content);
    if (c) this.saved.set(`comment:${c.id}`, { ...base, targetType: 'comment', targetId: c.id, threadId: c.threadId, dueAt: day(2), remindAt: day(4) - 14 * 3600 - 59 * 60, savedAt: nowS - 3600 });
    const m = this.db.messages.find((x) => x.content);
    if (m) this.saved.set(`message:${m.id}`, { ...base, targetType: 'message', targetId: m.id, threadId: null, conversationId: m.conversationId, savedAt: nowS - 7200 });
    const overdue = this.db.threads.find((t) => t.starred) ?? this.db.threads[2];
    if (overdue) {
      overdue.starred = true;
      this.saved.set(`thread:${overdue.id}`, { ...base, targetType: 'thread', targetId: overdue.id, threadId: overdue.id, dueAt: day(-1), savedAt: nowS - 86400 });
    }
    const done = this.db.threads.find((t) => t !== overdue && !t.starred && t.id !== this.db.threads[0]?.id);
    if (done) {
      done.starred = true;
      this.saved.set(`thread:${done.id}`, { ...base, targetType: 'thread', targetId: done.id, threadId: done.id, state: 'completed', completedAt: nowS - 86400, savedAt: nowS - 3 * 86400 });
    }
    // A reminder that fired: the thread is back in the Inbox with the reason Reminder.
    const back = this.db.threads[1];
    if (back) Object.assign(back, { reminderAt: nowS - 600, inInbox: true, done: false, triage: { reason: 'reminder', bucket: 'needs_you', signals: ['reminder'], why: 'You asked to be reminded', quiet: false, source: 'rules' } });
  }

  private savedJson(d: Omit<SavedItem, 'thread' | 'comment' | 'message' | 'conversation'>): SavedItem | null {
    if (d.targetType === 'thread') {
      const t = this.db.threads.find((x) => x.id === d.targetId);
      return t ? { ...d, thread: this.view(t) } : null;
    }
    if (d.targetType === 'comment') {
      const c = this.db.comments.find((x) => x.id === d.targetId && !x.deleted);
      const t = c && this.db.threads.find((x) => x.id === c.threadId);
      return c && t ? { ...d, comment: c, thread: this.view(t) } : null;
    }
    const msg = this.db.messages.find((x) => x.id === d.targetId);
    return msg ? { ...d, message: msg, conversation: this.conversation(msg.conversationId) } : null;
  }

  private savedRoute(method: string, path: string, q: URLSearchParams, b: Record<string, unknown>): unknown {
    const nowS = now();
    if (method === 'GET' && /^\/workspaces\/\d+\/saved$/.test(path)) {
      const state = q.get('state') === 'completed' ? 'completed' : 'open';
      for (const t of this.db.threads) {
        if (t.starred && !this.saved.has(`thread:${t.id}`)) this.saved.set(`thread:${t.id}`, { targetType: 'thread', targetId: t.id, threadId: t.id, conversationId: null, state: 'open', dueAt: null, remindAt: null, remindedAt: null, savedAt: t.lastUpdatedAt, completedAt: null });
      }
      const data = [...this.saved.values()].filter((d) => d.state === state && (d.targetType !== 'thread' || this.db.threads.find((t) => t.id === d.targetId)?.starred))
        .map((d) => this.savedJson(d)).filter((x): x is SavedItem => !!x);
      return { object: 'list', data, nextCursor: null };
    }
    const r = /^\/saved-items\/(thread|comment|message)\/(\d+)$/.exec(path);
    if (!r) return undefined;
    const type = r[1] as SavedItem['targetType'];
    const id = Number(r[2]);
    const key = `${type}:${id}`;
    const thread = type === 'thread' ? this.db.threads.find((t) => t.id === id) : undefined;
    if (method === 'DELETE') {
      this.saved.delete(key);
      if (thread) thread.starred = false;
      this.emit('saved_item.deleted', { targetType: type, targetId: id });
      return { ok: true };
    }
    if (method !== 'PUT') return undefined;
    if (typeof b.remindAt === 'number' && b.remindAt <= nowS + 60) throw new HttpError(422, 'validation_error', 'Pick a time in the future.');
    const comment = type === 'comment' ? this.db.comments.find((c) => c.id === id) : undefined;
    const message = type === 'message' ? this.db.messages.find((m) => m.id === id) : undefined;
    if (!thread && !comment && !message) throw new HttpError(404, 'not_found', 'Not found.');
    if (thread && !thread.starred) {
      thread.starred = true;
      this.saved.delete(key);
    }
    const cur = this.saved.get(key) ?? {
      targetType: type, targetId: id, threadId: thread?.id ?? comment?.threadId ?? null, conversationId: message?.conversationId ?? null,
      state: 'open' as const, dueAt: null, remindAt: null, remindedAt: null, savedAt: nowS, completedAt: null,
    };
    const next = { ...cur };
    if (b.dueAt !== undefined) next.dueAt = b.dueAt as number | null;
    if (b.remindAt !== undefined) Object.assign(next, { remindAt: b.remindAt, remindedAt: null });
    if (b.state !== undefined && b.state !== cur.state) {
      next.state = b.state as SavedItem['state'];
      next.completedAt = next.state === 'completed' ? nowS : null;
      if (next.state === 'completed') Object.assign(next, { remindAt: null, remindedAt: null });
    }
    this.saved.set(key, next);
    const item = this.savedJson(next)!;
    this.emit('saved_item.updated', { item });
    return item;
  }

  private seedPolls(): void {
    const t = this.db.threads[0];
    if (!t) return;
    const others = this.db.users.filter((u) => !u.bot && u.id !== this.db.meId).map((u) => u.id);
    const by = others[0] ?? this.db.meId;
    const open = this.addComment(t, { content: 'Which day works for the offsite?', poll: { question: 'Offsite day', options: ['Tuesday', 'Thursday', 'Friday'], closesAt: now() + 3 * 86_400 + 3600 } }, by);
    const openId = (open.parts!.find((p) => p.type === 'poll') as { pollId: number }).pollId;
    const opts = this.polls.get(openId)!.options.map((o) => o.id);
    others.slice(0, 4).forEach((u, i) => this.castVote(openId, u, [opts[i % 2 === 0 ? 0 : 2]!]));
    const closed = this.addComment(t, { content: '', poll: { question: 'Venue', options: ['Office', 'Lake house'], closesAt: now() + 3600 } }, by);
    const closedId = (closed.parts!.find((p) => p.type === 'poll') as { pollId: number }).pollId;
    const copts = this.polls.get(closedId)!.options.map((o) => o.id);
    others.forEach((u, i) => this.castVote(closedId, u, [copts[i < 3 ? 1 : 0]!]));
    this.castVote(closedId, this.db.meId, [copts[1]!]);
    this.closePollNow(closedId);
  }

  private eligible(): number {
    return this.db.users.filter((u) => !u.bot && !u.removed).length;
  }

  private pollView(id: number, viewer: number | null): Poll {
    const p = this.polls.get(id)!;
    const votes = this.pollVotes.get(id)!;
    const options = p.options.map((o) => {
      const voterIds = [...votes].filter(([, ids]) => ids.includes(o.id)).map(([u]) => u);
      return { id: o.id, label: o.label, count: voterIds.length, ...(p.anonymous ? {} : { voterIds }) };
    });
    const closed = p.closedAt !== null || (p.closesAt !== null && p.closesAt <= now());
    const top = Math.max(0, ...options.map((o) => o.count));
    return {
      ...p, options, closed, voters: [...votes.values()].filter((v) => v.length).length, eligible: this.eligible(),
      winners: closed && top > 0 ? options.filter((o) => o.count === top).map((o) => o.id) : [],
      ...(viewer !== null ? { myOptionIds: votes.get(viewer) ?? [] } : {}),
    };
  }

  // The poll part a post gets, with the poll stored here.
  private makePoll(input: PollInput, target: Poll['targetType'], targetId: number, place: { threadId?: number; conversationId?: number }, creator: number): Part {
    const id = Math.max(700, ...this.polls.keys()) + 1;
    const closesAt = input.closesIn ? now() + input.closesIn : input.closesAt ?? null;
    this.polls.set(id, {
      object: 'poll', id, workspaceId: 1, targetType: target, targetId, threadId: place.threadId ?? null, conversationId: place.conversationId ?? null, creator,
      question: input.question, multiple: !!input.multiple, anonymous: !!input.anonymous, addToSummary: target !== 'message' && input.addToSummary !== false,
      closesAt, closedAt: null, closed: false, options: input.options.map((label, i) => ({ id: id * 100 + i, label, count: 0 })), voters: 0, eligible: 0, winners: [],
    });
    this.pollVotes.set(id, new Map());
    return { type: 'poll', pollId: id, question: input.question, options: input.options };
  }

  private withPoll(input: PostInput, target: Poll['targetType'], targetId: number, place: { threadId?: number; conversationId?: number }, creator: number): { content: string; parts?: Part[] } {
    if (!input.poll) return { content: input.content };
    const part = this.makePoll(input.poll, target, targetId, place, creator);
    return this.pollPost(part, String(input.content ?? ''));
  }

  // The post's words on the poll part, and the poll as text at the end of the content.
  private pollPost(part: Part, words: string): { content: string; parts?: Part[] } {
    if (part.type !== 'poll') return { content: words };
    const { text: _old, ...bare } = part;
    const fallback = ['Poll: ' + part.question, ...part.options.map((o) => '- ' + o)].join('\n');
    const text = words.replace(fallback, '').trim();
    return { content: [text, fallback].filter(Boolean).join('\n\n'), parts: [text ? { ...bare, text } : bare] };
  }

  private editContent(post: { content: string; parts?: Part[] }, content: string): void {
    const poll = post.parts?.find((p) => p.type === 'poll');
    Object.assign(post, poll ? this.pollPost(poll, content) : { content });
  }

  private publishPoll(id: number, voter?: number): void {
    this.emit('poll.updated', this.pollView(id, null));
    if (voter !== undefined) this.emit('poll.updated', this.pollView(id, voter));
  }

  castVote(id: number, user: number, optionIds: number[]): void {
    this.pollVotes.get(id)!.set(user, optionIds);
  }

  closePollNow(id: number): void {
    const p = this.polls.get(id)!;
    p.closedAt = now();
  }

  private seedRecurring(): void {
    const ch = this.db.channels.find((c) => c.name === 'Engineering') ?? this.db.channels[0];
    if (!ch) return;
    const at = now();
    this.templates.push({ id: 1, workspaceId: 1, channelId: ch.id, name: 'Weekly check-in', title: 'Weekly check-in {date}', content: 'Wins:\n\nBlockers:\n\nNext week:',
      recipients: null, groups: null, notifyAudience: 'channel', createdBy: this.db.meId, createdAt: at, updatedAt: at });
    this.templates.push({ id: 2, workspaceId: 1, channelId: ch.id, name: 'Retro', title: 'Retro {date}', content: 'What went well?\n\nWhat could be better?',
      recipients: null, groups: null, notifyAudience: null, createdBy: this.db.meId, createdAt: at, updatedAt: at });
    const rule: RecurrenceRule = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' };
    const zone = deviceZone();
    const startsAt = nextOccurrence(rule, zone, at + 60, at)!;
    this.recurring.push({ id: 1, workspaceId: 1, channelId: ch.id, templateId: 1, authorId: this.db.meId, title: 'Weekly check-in {date}', content: 'Wins:\n\nBlockers:',
      recipients: null, groups: null, notifyAudience: 'channel', rule, timezone: zone, startsAt, nextAt: startsAt, paused: false, pausedReason: null,
      lastPostedAt: null, lastThreadId: null, createdAt: at, updatedAt: at });
    const monthly: RecurrenceRule = { freq: 'monthly', interval: 1, nth: -1, weekday: 5, time: '16:00' };
    const startsMonthly = nextOccurrence(monthly, zone, at + 60, at)!;
    this.recurring.push({ id: 2, workspaceId: 1, channelId: ch.id, templateId: 2, authorId: this.db.meId, title: 'Retro {date}', content: 'What went well?',
      recipients: null, groups: null, notifyAudience: null, rule: monthly, timezone: zone, startsAt: startsMonthly, nextAt: null, paused: true, pausedReason: 'manual',
      lastPostedAt: null, lastThreadId: null, createdAt: at, updatedAt: at });
  }

  private postRecurring(r: RecurringThread, at: number): Thread {
    const fill = (text: string) => fillDate(text, at, r.timezone);
    const out = this.route('POST', `/channels/${r.channelId}/threads`, { title: fill(r.title), content: fill(r.content), attachments: [] }) as { thread: Thread };
    Object.assign(r, { lastPostedAt: now(), lastThreadId: out.thread.id, updatedAt: now() });
    return out.thread;
  }

  sweepRecurring(): void {
    for (const r of this.recurring.filter((x) => x.nextAt != null && x.nextAt <= now())) {
      this.postRecurring(r, r.nextAt!);
      r.nextAt = nextOccurrence(r.rule, r.timezone, r.startsAt, now());
      this.emit('recurring_thread.updated', { recurringThread: r });
    }
  }

  private recurringRoute(method: string, path: string, b: Record<string, unknown>): unknown {
    const at = now();
    let m = /^\/channels\/(\d+)\/templates$/.exec(path);
    if (m) {
      const channelId = Number(m[1]);
      if (method === 'GET') return { object: 'list', data: this.templates.filter((x) => x.channelId === channelId) };
      const name = String(b.name ?? '').trim();
      if (!name) throw new HttpError(422, 'validation_error', 'Give it a name.');
      if (this.templates.some((x) => x.channelId === channelId && x.name.toLowerCase() === name.toLowerCase())) {
        throw new HttpError(409, 'template_name_taken', 'This channel already has a template with that name');
      }
      const tpl: ThreadTemplate = {
        id: Math.max(0, ...this.templates.map((x) => x.id)) + 1, workspaceId: 1, channelId, name, title: String(b.title ?? ''), content: String(b.content ?? ''),
        recipients: (b.recipients as number[]) ?? null, groups: (b.groups as number[]) ?? null, notifyAudience: (b.notifyAudience as ThreadTemplate['notifyAudience']) ?? null,
        createdBy: this.db.meId, createdAt: at, updatedAt: at,
      };
      this.templates.push(tpl);
      this.emit('thread_template.updated', { template: tpl, channelId });
      return tpl;
    }
    m = /^\/templates\/(\d+)$/.exec(path);
    if (m) {
      const tpl = this.templates.find((x) => x.id === Number(m![1]));
      if (!tpl) throw new HttpError(404, 'not_found', 'Not found.');
      if (method === 'DELETE') {
        this.templates = this.templates.filter((x) => x !== tpl);
        this.emit('thread_template.deleted', { id: tpl.id, channelId: tpl.channelId });
        return { ok: true };
      }
      for (const k of ['name', 'title', 'content', 'recipients', 'groups', 'notifyAudience'] as const) if (b[k] !== undefined) (tpl as unknown as Record<string, unknown>)[k] = b[k];
      tpl.updatedAt = at;
      this.emit('thread_template.updated', { template: tpl, channelId: tpl.channelId });
      return tpl;
    }
    m = /^\/channels\/(\d+)\/recurring-threads$/.exec(path);
    if (m) {
      const channelId = Number(m[1]);
      if (method === 'GET') return { object: 'list', data: this.recurring.filter((x) => x.channelId === channelId).sort((a, z) => (a.nextAt ?? Infinity) - (z.nextAt ?? Infinity)) };
      if (typeof b.startsAt !== 'number' || b.startsAt < at + 30) throw new HttpError(422, 'validation_error', 'Pick a start time in the future.');
      const rule = b.rule as RecurrenceRule;
      const zone = String(b.timezone ?? deviceZone());
      const first = nextOccurrence(rule, zone, b.startsAt, b.startsAt - 1);
      if (first == null) throw new HttpError(422, 'validation_error', 'Pick at least one day.');
      const r: RecurringThread = {
        id: Math.max(0, ...this.recurring.map((x) => x.id)) + 1, workspaceId: 1, channelId, templateId: (b.templateId as number) ?? null, authorId: this.db.meId,
        title: String(b.title ?? ''), content: String(b.content ?? ''), recipients: (b.recipients as number[]) ?? null, groups: (b.groups as number[]) ?? null,
        notifyAudience: (b.notifyAudience as RecurringThread['notifyAudience']) ?? null, rule, timezone: zone, startsAt: first, nextAt: first, paused: false, pausedReason: null,
        lastPostedAt: null, lastThreadId: null, createdAt: at, updatedAt: at,
      };
      this.recurring.push(r);
      this.emit('recurring_thread.updated', { recurringThread: r, channelId });
      return r;
    }
    m = /^\/recurring-threads\/(\d+)(\/post)?$/.exec(path);
    if (!m) return undefined;
    const r = this.recurring.find((x) => x.id === Number(m![1]));
    if (!r) throw new HttpError(404, 'not_found', 'Not found.');
    if (m[2] && method === 'POST') {
      const thread = this.postRecurring(r, at);
      this.emit('recurring_thread.updated', { recurringThread: r, channelId: r.channelId });
      return { object: 'recurring_thread_posted', id: r.id, thread };
    }
    if (method === 'DELETE') {
      this.recurring = this.recurring.filter((x) => x !== r);
      this.emit('recurring_thread.deleted', { id: r.id, channelId: r.channelId });
      return { ok: true };
    }
    if (method === 'PATCH') {
      for (const k of ['title', 'content', 'recipients', 'groups', 'notifyAudience', 'rule', 'timezone'] as const) if (b[k] !== undefined) (r as unknown as Record<string, unknown>)[k] = b[k];
      if (typeof b.startsAt === 'number') r.startsAt = nextOccurrence(r.rule, r.timezone, b.startsAt, b.startsAt - 1) ?? b.startsAt;
      const paused = b.paused === undefined ? r.paused : !!b.paused;
      Object.assign(r, { paused, pausedReason: paused ? 'manual' : null, nextAt: paused ? null : nextOccurrence(r.rule, r.timezone, r.startsAt, at), updatedAt: at });
      this.emit('recurring_thread.updated', { recurringThread: r, channelId: r.channelId });
      return r;
    }
    return undefined;
  }

  private seedScheduled(): void {
    const t = this.db.threads[0];
    const ch = this.db.channels.find((c) => c.id !== t?.channelId) ?? this.db.channels[0];
    const tomorrow9 = new Date();
    tomorrow9.setDate(tomorrow9.getDate() + 1);
    tomorrow9.setHours(9, 0, 0, 0);
    const base = { workspaceId: 1, channelId: null, threadId: null, conversationId: null, title: null, attachments: [], recipients: null, groups: null, notifyAudience: null, error: null, createdAt: now(), updatedAt: now() };
    if (t) this.scheduled.push({ ...base, id: 1, kind: 'comment', threadId: t.id, content: 'Morning all. The release notes are ready for review, comments by Friday please.', sendAt: Math.floor(tomorrow9.getTime() / 1000), status: 'scheduled' });
    if (ch) this.scheduled.push({ ...base, id: 2, kind: 'thread', channelId: ch.id, title: 'Weekly check-in', content: 'What did you ship, and what is next?', sendAt: now() - 3600, status: 'failed', error: { code: 'channel_archived', message: 'The channel was archived.' } });
  }

  // Posts whatever is due, as the server's sweep does.
  sweepScheduled(): void {
    for (const p of this.scheduled.filter((x) => x.status === 'scheduled' && x.sendAt <= now())) {
      try {
        this.sendScheduled(p);
      } catch (e) {
        Object.assign(p, { status: 'failed', error: { code: 'error', message: 'Something went wrong. Try sending it now.' } });
        this.emit('scheduled_post.updated', { scheduledPost: p });
      }
    }
  }

  private sendScheduled(p: ScheduledPost): { type: 'thread' | 'comment' | 'message'; id: number } {
    const input = { content: p.content, attachments: p.attachments, recipients: p.recipients ?? undefined, poll: p.poll ?? undefined } as PostInput;
    let sent: { type: 'thread' | 'comment' | 'message'; id: number };
    if (p.kind === 'comment') sent = { type: 'comment', id: this.addComment(this.thread(p.threadId!), input, this.db.meId).id };
    else if (p.kind === 'message') sent = { type: 'message', id: this.addMessage(this.conversation(p.conversationId!), input, this.db.meId).id };
    else {
      const c = this.channel(p.channelId!);
      if (c.archived) throw new HttpError(409, 'not_sent', 'The channel was archived.');
      const out = this.route('POST', `/channels/${c.id}/threads`, { title: p.title, content: p.content, attachments: p.attachments, poll: p.poll ?? undefined }) as { thread: Thread };
      sent = { type: 'thread', id: out.thread.id };
    }
    this.scheduled = this.scheduled.filter((x) => x.id !== p.id);
    this.emit('scheduled_post.deleted', { id: p.id, sent });
    return sent;
  }

  private scheduledRoute(method: string, path: string, b: Record<string, unknown>): unknown {
    const nowS = now();
    const checkAt = (at: unknown) => {
      if (typeof at !== 'number' || at < nowS + 30) throw new HttpError(422, 'validation_error', 'Pick a time in the future.');
      if (at > nowS + 366 * 86400) throw new HttpError(422, 'validation_error', 'Pick a time within a year.');
    };
    if (/^\/workspaces\/\d+\/scheduled-posts$/.test(path)) {
      if (method === 'GET') return { object: 'list', data: [...this.scheduled].sort((a, z) => a.sendAt - z.sendAt), nextCursor: null };
      checkAt(b.sendAt);
      if (!String(b.content ?? '').trim() && !((b.attachments as unknown[]) ?? []).length && !b.poll) throw new HttpError(422, 'validation_error', 'Write something or attach a file first.');
      if (this.scheduled.length >= 100) throw new HttpError(409, 'too_many_scheduled', 'You can schedule up to 100 posts');
      const kind = b.kind as ScheduledPost['kind'];
      const p: ScheduledPost = {
        id: Math.max(0, ...this.scheduled.map((x) => x.id)) + 1, workspaceId: 1, kind,
        channelId: kind === 'thread' ? Number(b.channelId) : null, threadId: kind === 'comment' ? Number(b.threadId) : null, conversationId: kind === 'message' ? Number(b.conversationId) : null,
        title: kind === 'thread' ? String(b.title ?? '') : null, content: String(b.content ?? ''), attachments: (b.attachments as Attachment[]) ?? [], poll: (b.poll as ScheduledPost['poll']) ?? null,
        recipients: (b.recipients as number[]) ?? null, groups: (b.groups as number[]) ?? null, notifyAudience: (b.notifyAudience as ScheduledPost['notifyAudience']) ?? null,
        sendAt: Number(b.sendAt), status: 'scheduled', error: null, createdAt: nowS, updatedAt: nowS,
      };
      this.scheduled.push(p);
      this.emit('scheduled_post.updated', { scheduledPost: p });
      return p;
    }
    const r = /^\/scheduled-posts\/(\d+)(\/send)?$/.exec(path);
    if (!r) return undefined;
    const p = this.scheduled.find((x) => x.id === Number(r[1]));
    if (!p) throw new HttpError(404, 'not_found', 'Not found.');
    if (r[2] && method === 'POST') {
      try {
        const sent = this.sendScheduled(p);
        return { object: 'scheduled_post_sent', id: p.id, sent, post: {} };
      } catch (e) {
        const message = e instanceof HttpError ? e.message : 'Something went wrong. Try sending it now.';
        Object.assign(p, { status: 'failed', error: { code: 'error', message } });
        this.emit('scheduled_post.updated', { scheduledPost: p });
        throw new HttpError(409, 'not_sent', message);
      }
    }
    if (method === 'GET') return p;
    if (method === 'DELETE') {
      this.scheduled = this.scheduled.filter((x) => x !== p);
      this.emit('scheduled_post.deleted', { id: p.id });
      return { ok: true };
    }
    if (method === 'PATCH') {
      if (b.sendAt !== undefined) checkAt(b.sendAt);
      else if (p.status === 'failed' && p.sendAt < nowS + 30) throw new HttpError(422, 'validation_error', 'Pick a time in the future.');
      for (const k of ['title', 'content', 'attachments', 'recipients', 'groups', 'notifyAudience', 'sendAt'] as const) if (b[k] !== undefined) (p as unknown as Record<string, unknown>)[k] = b[k];
      Object.assign(p, { status: 'scheduled', error: null, updatedAt: nowS });
      this.emit('scheduled_post.updated', { scheduledPost: p });
      return p;
    }
    return undefined;
  }

  private seedFollowUps(): void {
    const day = (add: number) => {
      const d = new Date();
      d.setDate(d.getDate() + add);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const comments = this.db.comments.filter((c) => !c.deleted && !c.systemMessage && c.id > 0);
    const mine = comments.find((c) => c.creator !== this.db.meId);
    const other = comments.find((c) => c.creator === this.db.meId) ?? comments[1];
    const t = this.db.threads[2] ?? this.db.threads[0];
    const msg = this.db.messages.find((m) => m.creator !== this.db.meId && !m.deleted && !m.systemMessage);
    const base = { workspaceId: 1, note: '', state: 'open' as const, overdue: false, dueToday: false, source: 'person' as const, assigneeAccess: 'ok' as const, completedAt: null, completedBy: null };
    const add = (f: Omit<FollowUp, 'id' | 'createdAt' | keyof typeof base> & Partial<FollowUp>) => this.followUps.push(this.decorate({ ...base, id: this.followUps.length + 1, createdAt: now() - 3600 * (5 - this.followUps.length), ...f }));
    if (mine) {
      const th = this.db.threads.find((x) => x.id === mine.threadId);
      add({ targetType: 'comment', targetId: mine.id, threadId: mine.threadId, conversationId: null, assigneeId: this.db.meId, creatorId: mine.creator ?? 2, note: 'Send the Q4 numbers', dueOn: day(2) });
      if (th) Object.assign(th, { inInbox: true, done: false });
    }
    if (other) add({ targetType: 'comment', targetId: other.id, threadId: other.threadId, conversationId: null, assigneeId: 3, creatorId: this.db.meId, dueOn: day(-2) });
    if (t) {
      add({ targetType: 'thread', targetId: t.id, threadId: t.id, conversationId: null, assigneeId: this.db.meId, creatorId: 4, dueOn: day(-1), note: 'Review the draft' });
      Object.assign(t, { inInbox: true, done: false });
    }
    if (msg) add({ targetType: 'message', targetId: msg.id, threadId: null, conversationId: msg.conversationId, assigneeId: this.db.meId, creatorId: msg.creator, dueOn: null, note: '' });
  }

  // overdue and dueToday from the due day, and what a list row shows about the post.
  private decorate(f: FollowUp): FollowUp {
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const open = f.state === 'open';
    const post = this.followUpPost(f.targetType, f.targetId);
    return { ...f, overdue: open && !!f.dueOn && f.dueOn < today, dueToday: open && f.dueOn === today, post };
  }

  private followUpPost(type: FollowUpTargetType, id: number): FollowUp['post'] {
    if (type === 'message') {
      const m = this.db.messages.find((x) => x.id === id);
      return m ? { snippet: toPlainText(m.content).slice(0, 140), creator: m.creator, threadTitle: null, channelId: null } : null;
    }
    const c = type === 'comment' ? this.db.comments.find((x) => x.id === id) : undefined;
    const t = this.db.threads.find((x) => x.id === (c ? c.threadId : id));
    if (!t) return null;
    return { snippet: toPlainText(c ? c.content : t.content).slice(0, 140), creator: c ? c.creator : t.creator, threadTitle: t.title, channelId: t.channelId };
  }

  get aiEnabled(): boolean {
    return this.db.workspace.aiEnabled ?? false;
  }

  followUpsOn(type: FollowUpTargetType, id: number): FollowUp[] {
    return this.followUps.filter((f) => f.targetType === type && f.targetId === id).map((f) => this.decorate(f));
  }

  // Suggested follow-ups, made up from the posts after the chosen one: the first sentence of up to
  // two posts that ask for something, the first with its author and a due day, the second with nobody.
  private suggestFollowUps(b: Record<string, unknown>): unknown {
    if (!this.ai) throw new HttpError(404, 'not_found', 'No model is set up on this server to suggest follow-ups');
    if (!this.aiEnabled) throw new HttpError(403, 'ai_off', 'AI is off for this workspace. An admin can turn it on in the workspace settings.');
    const day = (add: number) => {
      const d = new Date();
      d.setDate(d.getDate() + add);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    type P = { type: 'thread' | 'comment' | 'message'; id: number; creator: number | null; content: string };
    let posts: P[];
    if (b.threadId != null) {
      const t = this.db.threads.find((x) => x.id === Number(b.threadId));
      if (!t) throw new HttpError(404, 'not_found', 'Not found.');
      const comments = this.db.comments.filter((c) => c.threadId === t.id && !c.deleted && !c.systemMessage && c.id > 0);
      const from = b.fromCommentId != null ? comments.findIndex((c) => c.id === Number(b.fromCommentId)) : -1;
      posts = [...(from < 0 ? [{ type: 'thread' as const, id: t.id, creator: t.creator, content: t.content }] : []),
        ...comments.slice(Math.max(0, from)).map((c) => ({ type: 'comment' as const, id: c.id, creator: c.creator, content: c.content }))];
    } else {
      const msgs = this.db.messages.filter((m) => m.conversationId === Number(b.conversationId) && !m.deleted && !m.systemMessage && m.id > 0);
      const from = b.fromMessageId != null ? msgs.findIndex((m) => m.id === Number(b.fromMessageId)) : 0;
      posts = msgs.slice(Math.max(0, from)).map((m) => ({ type: 'message' as const, id: m.id, creator: m.creator, content: m.content }));
    }
    const asks = /\b(can you|could you|please|will you|i'll|i will|let's|need to|by (mon|tue|wed|thu|fri|sat|sun|tomorrow|next))/i;
    const found = posts
      .map((p) => ({ p, sentence: (toPlainText(p.content).split(/(?<=[.?!])\s/).find((x) => asks.test(x)) ?? '').trim() }))
      .filter((x) => x.sentence)
      .slice(0, 2);
    const suggestions = found.map(({ p, sentence }, i) => ({
      text: sentence.replace(/^(can you|could you|please|will you|i'll|i will|let's)\s+/i, '').replace(/[?.!]+$/, '').replace(/^./, (c) => c.toUpperCase()).slice(0, 120),
      assigneeId: i === 0 ? p.creator : null,
      dueDate: i === 0 ? day(3) : null,
      source: { type: p.type, id: p.id },
      quote: sentence.slice(0, 300),
    }));
    return { object: 'follow_up_suggestions', suggestions };
  }

  private followUpRoute(method: string, path: string, b: Record<string, unknown>, q: URLSearchParams): unknown {
    if (path === '/follow-up-suggestions' && method === 'POST') return this.suggestFollowUps(b);
    if (/^\/workspaces\/\d+\/follow-ups$/.test(path) && method === 'GET') {
      const role = q.get('role') ?? 'assignee';
      const state = q.get('state') ?? 'open';
      const threadId = q.get('threadId') ? Number(q.get('threadId')) : null;
      const rows = this.followUps.filter((f) => (role === 'all' ? f.threadId === threadId : role === 'assignee' ? f.assigneeId === this.db.meId : f.creatorId === this.db.meId)
        && (state === 'all' || f.state === state) && (threadId === null || f.threadId === threadId));
      return { object: 'list', data: rows.map((f) => this.decorate(f)), nextCursor: null };
    }
    if (path === '/follow-ups' && method === 'POST') {
      const type = b.targetType as FollowUpTargetType;
      const id = Number(b.targetId);
      const assigneeId = Number(b.assigneeId);
      if (this.followUps.some((f) => f.targetType === type && f.targetId === id && f.assigneeId === assigneeId && f.state === 'open')) {
        throw new HttpError(409, 'follow_up_exists', 'They already have a follow-up on this');
      }
      const threadId = type === 'message' ? null : type === 'thread' ? id : this.db.comments.find((c) => c.id === id)?.threadId ?? null;
      const conversationId = type === 'message' ? this.db.messages.find((m) => m.id === id)?.conversationId ?? null : null;
      const f = this.decorate({
        id: Math.max(0, ...this.followUps.map((x) => x.id)) + 1, workspaceId: 1, targetType: type, targetId: id, threadId, conversationId, assigneeId, creatorId: this.db.meId,
        note: String(b.note ?? ''), dueOn: (b.dueOn as string | null) ?? null, state: 'open', overdue: false, dueToday: false, source: b.source === 'suggestion' ? 'suggestion' : 'person', assigneeAccess: 'ok',
        createdAt: now(), completedAt: null, completedBy: null,
      });
      this.followUps.push(f);
      this.emit('follow_up.updated', { followUp: f });
      return f;
    }
    const r = /^\/follow-ups\/(\d+)$/.exec(path);
    if (!r) return undefined;
    const f = this.followUps.find((x) => x.id === Number(r[1]));
    if (!f) throw new HttpError(404, 'not_found', 'Not found.');
    if (method === 'GET') return this.decorate(f);
    if (method === 'DELETE') {
      this.followUps = this.followUps.filter((x) => x !== f);
      this.emit('follow_up.deleted', { id: f.id, targetType: f.targetType, targetId: f.targetId, threadId: f.threadId, conversationId: f.conversationId });
      return { object: 'follow_up', id: f.id, deleted: true };
    }
    if (method === 'PATCH') {
      if (b.state === 'done' && f.state === 'open') Object.assign(f, { state: 'done', completedAt: now(), completedBy: this.db.meId });
      if (b.state === 'open' && f.state === 'done') Object.assign(f, { state: 'open', completedAt: null, completedBy: null });
      for (const k of ['dueOn', 'assigneeId', 'note'] as const) if (b[k] !== undefined) (f as unknown as Record<string, unknown>)[k] = b[k];
      const next = this.decorate(f);
      Object.assign(f, next);
      this.emit('follow_up.updated', { followUp: next });
      return next;
    }
    return undefined;
  }

  setBilling(fixture: BillingFixture): void {
    this.billing = fixture;
    this.onBillingChange(fixture);
  }

  billingInfo(): BillingInfo | null {
    if (this.billing === 'off') return null;
    const day = 86400;
    const members = this.db.users.filter((u) => !u.bot).length;
    const base = { enabled: true as const, billableMembers: members, seats: 0, trialEndsAt: null, currentPeriodEnd: null, readOnly: false, hasSubscription: false };
    switch (this.billing) {
      case 'trialing':
        return { ...base, status: 'trialing', trialEndsAt: now() + 9 * day };
      case 'trial_ended':
        return { ...base, status: 'trialing', trialEndsAt: now() - 2 * day, readOnly: true };
      case 'active':
        return { ...base, status: 'active', seats: members, currentPeriodEnd: now() + 21 * day, hasSubscription: true };
      case 'past_due':
        return { ...base, status: 'past_due', seats: members, currentPeriodEnd: now() - 3 * day, hasSubscription: true, readOnlyAt: now() + 4 * day };
      case 'no_plan':
        return { ...base, status: 'incomplete', readOnly: true };
      case 'canceled':
        return { ...base, status: 'canceled', seats: members, currentPeriodEnd: now() - 5 * day, readOnly: true, hasSubscription: true };
      default:
        return null;
    }
  }

  // The only admin of a team with other people can't delete their account; the only person in a team takes it along.
  private deletionImpact() {
    const team = { id: this.db.workspace.id, name: this.db.workspace.name };
    const me = this.me();
    const humans = this.db.users.filter((u) => !u.bot);
    const lastAdmin = me.role === 'ADMIN' && humans.filter((u) => u.role === 'ADMIN').length <= 1;
    if (!lastAdmin) return { blockedBy: [], willDelete: [] };
    return humans.length > 1 ? { blockedBy: [team], willDelete: [] } : { blockedBy: [], willDelete: [team] };
  }

  // The links people open before they have a session. The token picks the case:
  // /invite/new, /invite/claim (an imported account), /invite/unconfirmed (one an import has to confirm), /invite/existing, /invite/expired, /invite/used;
  // /reset/expired and /verify/expired fail, any other token works.
  private signedOutRoute(method: string, path: string, b: Record<string, unknown>): unknown {
    const invite = /^\/invites\/([^/]+)(\/accept)?$/.exec(path);
    if (invite && method === 'GET' && !invite[2]) {
      const token = decodeURIComponent(invite[1]);
      if (token === 'expired') throw new HttpError(410, 'invite_expired', 'This invite has expired.');
      if (token === 'used') throw new HttpError(410, 'invite_used', 'This invite was already used.');
      if (!['new', 'claim', 'unconfirmed', 'existing'].includes(token)) throw new HttpError(404, 'not_found', 'Not found.');
      const inviter = this.db.users[0];
      return {
        workspace: { id: this.db.workspace.id, name: this.db.workspace.name },
        email: token === 'existing' ? (this.db.users[1]?.email ?? 'priya@example.com') : 'jordan@example.com',
        role: 'USER',
        invitedBy: { id: inviter.id, name: inviter.name },
        expiresAt: now() + 7 * 86400,
        accountExists: token === 'existing',
        claimsImportedAccount: token === 'claim',
        importUnconfirmed: token === 'unconfirmed',
      };
    }
    if (invite && method === 'POST' && invite[2]) {
      if (!['new', 'claim', 'unconfirmed', 'existing'].includes(invite[1])) throw new HttpError(410, 'invite_expired', 'This invite has expired.');
      if (!this.loggedIn && (!b.name || String(b.password ?? '').length < 8)) throw new HttpError(400, 'invalid_input', 'Add your name and a password of at least 8 characters.');
      this.loggedIn = true;
      return { user: this.me(), workspace: this.db.workspace };
    }
    const join = /^\/join\/([^/]+)(\/request|\/accept)?$/.exec(path);
    if (join) {
      // Only the link 'team' opens a team in the mock.
      if (decodeURIComponent(join[1]!) !== 'team') throw new HttpError(404, 'not_found', 'Not found.');
      if (method === 'GET') return { workspace: { id: this.db.workspace.id, name: this.db.workspace.name, avatarUrl: null } };
      if (join[2] === '/request') return {};
      if (join[2] === '/accept' && this.loggedIn) return { workspace: this.db.workspace, joined: false };
    }
    if (method === 'POST' && path === '/auth/password-reset') return {};
    if (method === 'POST' && path === '/auth/password-reset/confirm') {
      if (b.token === 'expired') throw new HttpError(400, 'invalid_token', 'This link has expired.');
      return { ok: true };
    }
    if (method === 'POST' && path === '/signup') return {};
    const signup = /^\/signup\/([^/]+)$/.exec(path);
    if (signup && method === 'GET' && signup[1] !== 'complete') {
      if (signup[1] === 'expired') throw new HttpError(400, 'invalid_token', 'This link has expired.');
      return { email: 'jordan@example.com', expiresAt: now() + 86400 };
    }
    return undefined;
  }

  handle(method: string, url: string, body: unknown): MockResponse {
    try {
      return { status: 200, body: this.route(method, url, (body ?? {}) as Record<string, unknown>) };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: { code: e.code, message: e.message } } };
      return { status: 500, body: { error: { code: 'internal', message: String(e) } } };
    }
  }

  private importPolls = 0;

  private importJobAt(id: number, poll: number) {
    const steps: [string, string][] = [['export', 'users'], ['export', 'channels'], ['export', 'comments'], ['export', 'messages'], ['export', 'files'], ['load', 'files'], ['load', 'users'], ['load', 'threads'], ['load', 'conversations'], ['load', 'search']];
    const at = steps[poll];
    if (!at) return { id, workspaceId: this.db.workspace.id, status: 'done', progress: { scope: 'workspace', phase: 'done', counts: { users: 4, channels: 6, threads: 120, comments: 900 } }, error: null, createdAt: now(), finishedAt: now() };
    return { id, workspaceId: this.db.workspace.id, status: 'running', progress: { scope: 'workspace', phase: at[0], step: at[1], done: 3, total: 10 }, error: null, createdAt: now(), finishedAt: null };
  }

  private route(method: string, url: string, b: Record<string, unknown>): unknown {
    const u = new URL(url, 'http://mock');
    const path = u.pathname.replace(/^\/api\/v1/, '');
    const q = u.searchParams;
    const m = (re: RegExp) => re.exec(path);
    const is = (meth: string, re: RegExp) => method === meth && re.test(path);

    if (is('GET', /^\/setup-status$/)) return { needsSetup: this.needsSetup, signupAllowed: true, emailInEnabled: true, ...(this.needsSetup ? {} : { signInProviders: ['google', 'apple'] }) };
    // The mock has no provider to go to, so a sign-in comes straight back the way a failed one does.
    const signInStart = method === 'POST' ? m(/^\/auth\/oauth\/(google|apple)\/start$/) : null;
    if (signInStart) return { url: `${String(b.from ?? '/login')}?signin_error=failed&provider=${signInStart[1]}` };
    const emailIn = m(/^\/(threads|channels|conversations)\/(\d+)\/email-address(\/reset)?$/);
    if (method === 'POST' && emailIn) {
      const key = emailIn[1]! + emailIn[2]!;
      if (emailIn[3] || !this.emailTokens.has(key)) this.emailTokens.set(key, (this.emailTokens.size + 1).toString(16).padStart(2, '0') + 'c3a91f0e5b7d4286a1f3c0d9e8b7a654'.slice(2));
      return { object: 'email_address', kind: emailIn[1]!.slice(0, -1), targetId: Number(emailIn[2]), address: this.emailTokens.get(key)! + '@in.example.com' };
    }
    if (is('POST', /^\/setup$/)) {
      if (!this.needsSetup) throw new HttpError(409, 'already_setup', 'This server is already set up.');
      const me = this.db.users[0];
      Object.assign(me, { name: String(b.name), shortName: String(b.name).split(' ')[0], email: String(b.email) });
      this.db.workspace.name = String(b.workspaceName);
      this.db.users = [me];
      this.db.channels = this.db.channels.slice(0, 1);
      this.needsSetup = false;
      this.loggedIn = true;
      return { user: me, token: 'mock', workspace: this.db.workspace };
    }
    if (is('POST', /^\/auth\/login$/)) {
      const user = this.db.users.find((x) => x.email?.toLowerCase() === String(b.email).toLowerCase());
      if (!user || !b.password || String(b.password).length < 4) throw new HttpError(401, 'invalid_credentials', "That email and password don't match.");
      this.db.meId = user.id;
      this.loggedIn = true;
      return { user, token: 'mock' };
    }
    const signedOut = this.signedOutRoute(method, path, b);
    if (signedOut !== undefined) return signedOut;
    if (!this.loggedIn) throw new HttpError(401, 'unauthenticated', 'Sign in to continue.');
    // A Twist import that moves one step on each poll, so the warm line can be seen without Twist.
    if (is('POST', /^\/workspaces\/\d+\/import\/twist$/)) return { job: this.importJobAt(1, 0) };
    const importJob = method === 'GET' ? m(/^\/import-jobs\/(\d+)$/) : null;
    if (importJob) return { job: this.importJobAt(Number(importJob[1]), this.importPolls++) };
    this.sweepScheduled();
    const scheduled = this.scheduledRoute(method, path, b);
    if (scheduled !== undefined) return scheduled;
    const savedOut = this.savedRoute(method, path, q, b);
    if (savedOut !== undefined) return savedOut;
    this.sweepRecurring();
    const recurring = this.recurringRoute(method, path, b);
    if (recurring !== undefined) return recurring;
    const followUp = this.followUpRoute(method, path, b, q);
    if (followUp !== undefined) return followUp;
    if (is('POST', /^\/auth\/logout$/)) {
      this.loggedIn = false;
      return {};
    }
    // Like the server, readOnly is only there when billing is on.
    const billing = this.billingInfo();
    if (is('GET', /^\/auth\/me$/)) {
      return { user: this.me(), workspaces: [{ ...this.db.workspace, aiEnabled: this.aiEnabled, role: this.me().role, ...(billing ? { readOnly: billing.readOnly } : {}) }], capabilities: { butler: this.ai, summaries: this.ai } };
    }

    if (is('GET', /^\/workspaces\/\d+\/billing$/)) {
      if (!billing) throw new HttpError(404, 'not_found', 'Not found.');
      return billing;
    }
    if (is('POST', /^\/workspaces\/\d+\/billing\/(checkout|portal)$/)) {
      if (!billing) throw new HttpError(404, 'not_found', 'Not found.');
      if (path.endsWith('/checkout')) this.setBilling('active');
      return { url: '/settings/billing?checkout=' + (path.endsWith('/checkout') ? 'success' : 'cancel') + '&workspace=1' };
    }
    if (method !== 'GET' && billing?.readOnly && BLOCKED_WHEN_READ_ONLY.some((re) => re.test(path))) {
      throw new HttpError(402, 'payment_required', 'This workspace is read-only. An admin can restore it in Settings > Billing.');
    }

    if (is('GET', /^\/health$/)) return { status: 'ok', schemaVersion: 30 };
    if (is('PATCH', /^\/me$/)) {
      const { tourCompleted, ...profile } = b as { tourCompleted?: boolean };
      Object.assign(this.me(), profile, b.lang ? { langSet: true } : {});
      // The demo shows the first-run tour until it's finished or skipped, like a new member.
      if (tourCompleted === true) this.me().tourCompletedAt ??= Math.floor(Date.now() / 1000);
      return { user: this.me() };
    }
    // The transport has already stored the picked photo (install.ts).
    if (is('PUT', /^\/me\/avatar$/)) return { user: this.me() };
    if (is('DELETE', /^\/me\/avatar$/)) {
      this.me().avatarUrl = null;
      return { user: this.me() };
    }
    if (is('PUT', /^\/me\/away$/)) {
      this.me().away = { type: b.type as 'vacation', from: (b.from as number | null) ?? null, to: (b.to as number | null) ?? null };
      return { user: this.me() };
    }
    if (is('DELETE', /^\/me\/away$/)) {
      this.me().away = null;
      return { user: this.me() };
    }
    if (is('PUT', /^\/me\/snooze$/)) {
      this.me().snoozeUntil = Number(b.until);
      return { user: this.me() };
    }
    if (is('DELETE', /^\/me\/snooze$/)) {
      this.me().snoozeUntil = null;
      return { user: this.me() };
    }
    if (is('GET', /^\/me\/logins$/)) return { available: ['google', 'apple'], hasPassword: true, logins: this.logins };
    const login = method === 'DELETE' ? m(/^\/me\/logins\/(google|apple)$/) : null;
    if (login) {
      this.logins = this.logins.filter((l) => l.provider !== login[1]);
      return { available: ['google', 'apple'], hasPassword: true, logins: this.logins };
    }
    if (is('GET', /^\/me\/emails$/)) return { primary: this.me().email, emails: this.extraEmails };
    if (is('POST', /^\/me\/emails$/)) {
      if (!b.password || String(b.password).length < 4) throw new HttpError(401, 'invalid_credentials', 'Password is wrong');
      this.pendingEmails.push(String(b.email));
      return {};
    }
    if (is('DELETE', /^\/me\/emails\/(\d+)$/)) {
      const id = Number(/\/(\d+)$/.exec(path)![1]);
      this.extraEmails = this.extraEmails.filter((e) => e.id !== id);
      return { primary: this.me().email, emails: this.extraEmails };
    }
    if (is('PUT', /^\/me\/dnd$/)) {
      this.me().dnd = { daily: (b.daily as { start: string; end: string } | null) ?? null, offDays: (b.offDays as number[]) ?? [] };
      return { user: this.me() };
    }
    if (is('DELETE', /^\/me\/dnd$/)) {
      this.me().dnd = null;
      return { user: this.me() };
    }
    if (is('GET', /^\/me\/deletion$/)) return this.deletionImpact();
    if (is('POST', /^\/me\/delete$/)) {
      if (String(b.password ?? '').length < 4) throw new HttpError(401, 'invalid_credentials', 'Current password is wrong');
      const { blockedBy } = this.deletionImpact();
      if (blockedBy.length) throw new HttpError(409, 'last_admin', 'You are the only admin of ' + blockedBy.map((w) => w.name).join(', ') + '.');
      this.loggedIn = false;
      return { ok: true, deletedWorkspaces: [] };
    }
    if (is('POST', /^\/workspaces\/\d+\/delete$/)) {
      if (this.me().role !== 'ADMIN') throw new HttpError(403, 'forbidden', 'Admins only');
      if (String(b.password ?? '').length < 4) throw new HttpError(401, 'invalid_credentials', 'Current password is wrong');
      return { ok: true };
    }
    if (is('GET', /^\/workspaces\/\d+\/invite-link$/)) return { link: this.inviteLink };
    if (is('POST', /^\/workspaces\/\d+\/invite-link\/reset$/)) {
      this.inviteLink = 'http://localhost/join/' + Math.random().toString(36).slice(2, 12);
      return { link: this.inviteLink };
    }
    if (is('GET', /^\/workspaces\/\d+\/notification-settings$/)) {
      return { object: 'notification_settings', workspaceId: +path.split('/')[2]!, ...this.notificationSettings };
    }
    if (is('PATCH', /^\/workspaces\/\d+\/notification-settings$/)) {
      Object.assign(this.notificationSettings, b);
      return { object: 'notification_settings', workspaceId: +path.split('/')[2]!, ...this.notificationSettings };
    }
    if (is('GET', /^\/workspaces\/\d+\/ai$/)) {
      return { object: 'workspace_ai', enabled: this.aiEnabled, provider: this.ai ? { kind: 'anthropic', host: 'api.anthropic.com', model: 'claude-haiku-4-5' } : null };
    }
    if (is('PATCH', /^\/workspaces\/\d+$/)) {
      if (b.aiEnabled === true && !this.ai) throw new HttpError(409, 'ai_not_set_up', 'This server has no AI model set up.');
      if (typeof b.name === 'string') this.db.workspace.name = b.name;
      for (const k of ['preventInviting', 'preventGuests', 'preventIntegrations', 'linkPreviews', 'aiEnabled'] as const) if (typeof b[k] === 'boolean') (this.db.workspace as Record<string, unknown>)[k] = b[k];
      if (typeof b.accent === 'string') {
        if (!['blue', 'green', 'teal', 'rust', 'crimson', 'graphite'].includes(b.accent)) throw new HttpError(400, 'invalid_request', 'Unknown accent');
        (this.db.workspace as { accent?: string }).accent = b.accent;
      }
      if ('avatarFileId' in b) (this.db.workspace as { avatarUrl?: string | null }).avatarUrl = b.avatarFileId ? (this.logoUrls.get(String(b.avatarFileId)) ?? null) : null;
      return { workspace: { ...this.db.workspace, aiEnabled: this.aiEnabled, role: 'ADMIN' } };
    }
    if (is('POST', /^\/workspaces$/)) return { workspace: { id: 2, name: String(b.name ?? 'New team'), role: 'ADMIN' } };

    if (this.scenario === 'error' && method === 'GET' && !/\/(users|groups|unread)$/.test(path)) {
      throw new HttpError(503, 'unavailable', 'The server is temporarily unavailable.');
    }

    const githubEvents = this.githubEventRoute(method, path, b);
    if (githubEvents !== undefined) return githubEvents;

    let r;
    if (is('GET', /^\/workspaces\/\d+\/users$/)) return { users: this.db.users };
    if (is('PATCH', /^\/workspaces\/\d+\/users\/\d+$/)) {
      const target = this.db.users.find((u) => u.id === +path.split('/').pop()!);
      if (!target) throw new HttpError(404, 'not_found', 'User not found');
      target.role = b.role as typeof target.role;
      return {};
    }
    if (is('DELETE', /^\/workspaces\/\d+\/users\/\d+$/)) {
      const uid = +path.split('/').pop()!;
      const target = this.db.users.find((u) => u.id === uid);
      if (!target) throw new HttpError(404, 'not_found', 'User not found');
      if (target.role === 'ADMIN' && this.db.users.filter((u) => u.role === 'ADMIN' && !u.bot).length <= 1) throw new HttpError(409, 'last_admin', 'A workspace needs at least one admin');
      this.db.users = this.db.users.filter((u) => u.id !== uid);
      return {};
    }
    if (is('GET', /^\/workspaces\/\d+\/users\/\d+\/channels$/)) {
      const uid = Number(/users\/(\d+)\/channels$/.exec(path)![1]);
      return { channels: this.db.channels.filter((c) => (c.memberIds ?? []).includes(uid)).map((c) => ({ id: c.id, name: c.name, public: c.public })) };
    }
    if (is('DELETE', /^\/workspaces\/\d+\/users\/\d+\/channels$/)) {
      const uid = Number(/users\/(\d+)\/channels$/.exec(path)![1]);
      for (const c of this.db.channels) c.memberIds = (c.memberIds ?? []).filter((m) => m !== uid);
      return { channels: [] };
    }
    if (is('GET', /^\/workspaces\/\d+\/groups$/)) return { groups: this.db.groups };
    if (is('GET', /^\/workspaces\/\d+\/channels$/)) {
      const a = q.get('archived') ?? '0';
      return { channels: this.db.channels.filter((c) => (a === 'all' ? true : a === '1' ? c.archived : !c.archived)).filter((c) => c.public || c.isMember) };
    }
    if (is('POST', /^\/workspaces\/\d+\/channels$/)) {
      const name = String(b.name ?? '').trim();
      if (!name) throw new HttpError(422, 'invalid', 'Give the channel a name.');
      if (this.db.channels.some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'exists', 'A channel with that name already exists.');
      const c = {
        id: Math.max(...this.db.channels.map((x) => x.id)) + 1, workspaceId: 1, name, description: String(b.description ?? ''), public: b.public !== false, archived: false, isMember: true, favorited: false, createdAt: now(),
        creator: this.db.meId, color: typeof b.color === 'number' ? b.color : null, symbol: (b.symbol as Channel['symbol']) ?? null, memberIds: [...new Set([this.db.meId, ...((b.userIds as number[] | undefined) ?? [])])],
        defaultRecipients: (b.defaultRecipients as number[] | undefined) ?? [], defaultGroups: (b.defaultGroups as number[] | undefined) ?? [], useDefaultRecipients: !!b.useDefaultRecipients,
        alerts: b.alerts === true,
      };
      if (c.alerts && this.me().role !== 'ADMIN') throw new HttpError(403, 'forbidden', 'Only admins can make an alerts channel.');
      this.db.channels.push(c);
      this.emit('channel.created', c);
      return { channel: c };
    }
    if (is('GET', /^\/workspaces\/\d+\/invites$/)) return { invites: this.invites };
    if (is('GET', /^\/workspaces\/\d+\/webhooks\/incoming$/)) return { webhooks: [] };
    if (is('POST', /^\/workspaces\/\d+\/invites$/)) {
      const email = String(b.email ?? '').trim();
      if (!email.includes('@')) throw new HttpError(422, 'invalid', 'Enter a valid email address.');
      const invite = { id: Math.max(0, ...this.invites.map((i) => i.id)) + 1, workspaceId: 1, email, role: String(b.role ?? 'USER') as 'USER', invitedBy: this.db.meId, createdAt: now(), expiresAt: now() + 7 * 86400, channelIds: (b.channelIds as number[] | undefined) ?? [] };
      this.invites.unshift(invite);
      return { invite, link: 'https://hidoki.example.com/invite/' + btoa(email).replace(/=/g, '') };
    }
    if (is('POST', /^\/invites\/\d+\/resend$/)) {
      const invite = this.invites.find((i) => i.id === Number(/\/(\d+)\/resend$/.exec(path)![1]));
      if (!invite) throw new HttpError(404, 'not_found', 'Invite not found.');
      invite.expiresAt = now() + 7 * 86400;
      return { invite };
    }
    if (is('DELETE', /^\/invites\/\d+$/)) {
      this.invites = this.invites.filter((i) => i.id !== Number(/\/(\d+)$/.exec(path)![1]));
      return {};
    }
    if (is('GET', /^\/workspaces\/\d+\/unread$/)) return this.unread();
    if (is('GET', /^\/workspaces\/\d+\/conversations$/)) {
      const a = q.get('archived') ?? '0';
      const kinds = q.get('kind')?.split(',');
      return { conversations: this.db.conversations.filter((c) => c.userIds.includes(this.db.meId) && (a === 'all' ? true : a === '1' ? !!c.archived : !c.archived)).map(withKind).filter((c) => !kinds || kinds.includes(c.kind!)) };
    }
    if (is('POST', /^\/workspaces\/\d+\/conversations\/mark-all-read$/)) {
      for (const c of this.db.conversations) if (c.userIds.includes(this.db.meId)) c.lastReadObjIndex = c.lastObjIndex;
      this.emit('unread.updated', this.unread());
      return {};
    }
    if (is('POST', /^\/workspaces\/\d+\/conversations$/)) {
      const ids = [...new Set([...(b.userIds as number[]), this.db.meId])].sort();
      let c = this.db.conversations.find((x) => !x.title && [...x.userIds].sort().join() === ids.join());
      if (!c) {
        c = withKind({ id: Math.max(300, ...this.db.conversations.map((x) => x.id)) + 1, workspaceId: 1, title: (b.title as string) ?? null, userIds: ids, lastActiveAt: now(), lastObjIndex: 0, lastReadObjIndex: 0 });
        this.db.conversations.push(c);
        this.emit('conversation.created', c);
      }
      return { conversation: c };
    }
    if (is('GET', /^\/workspaces\/\d+\/inbox$/)) {
      const f = q.get('filter') ?? 'active';
      const before = Number(q.get('before') ?? Infinity);
      const limit = Number(q.get('limit') ?? 50);
      const fav = q.get('favorites') === '1';
      // scope=alerts: every thread in a joined, unarchived alerts channel, in the Inbox or not.
      const alerts = q.get('scope') === 'alerts';
      const inScope = (t: Thread) => {
        if (!alerts) return !!t.inInbox;
        const c = this.db.channels.find((x) => x.id === t.channelId);
        return !!c?.alerts && !!c.isMember && !c.archived;
      };
      const rows = this.db.threads.filter((t) => inScope(t) && t.lastUpdatedAt < before && (f === 'all' || (f === 'done' ? t.done : !t.done)) && (!fav || this.channel(t.channelId).favorited)).sort((a, z) => z.lastUpdatedAt - a.lastUpdatedAt);
      return { threads: rows.slice(0, limit).map((t) => this.view(t)), hasMore: rows.length > limit };
    }
    // Like the server: every thread is checked first, then all change or none do.
    if (is('POST', /^\/workspaces\/\d+\/inbox\/bulk$/)) {
      const ids = [...new Set(b.threadIds as number[])];
      if (!ids.length || ids.length > 500) throw new HttpError(400, 'validation', 'Send between 1 and 500 threads.');
      const threads = ids.map((id) => this.thread(id));
      const a = b.action as string;
      for (const t of threads) {
        if (a === 'done' || a === 'undone') Object.assign(t, { done: a === 'done', inInbox: true });
        if (a === 'done') t.reminderAt = null;
        const had = (b.reminders as { threadId: number; reminderAt: number }[] | undefined)?.find((x) => x.threadId === t.id);
        if (a === 'undone' && had) t.reminderAt = had.reminderAt;
        if (a === 'star' || a === 'unstar') t.starred = a === 'star';
        if (a === 'read') t.lastReadObjIndex = t.lastObjIndex;
        if (a === 'unread') t.lastReadObjIndex = Math.max(-1, t.lastObjIndex - 1);
        this.emit('thread.updated', this.view(t));
      }
      this.emit('unread.updated', this.unread());
      return { ok: true, count: threads.length };
    }
    if (is('POST', /^\/threads\/bulk-move$/)) {
      const ids = [...new Set(b.threadIds as number[])];
      if (!ids.length || ids.length > 200) throw new HttpError(400, 'validation', 'Send between 1 and 200 threads.');
      const to = this.channel(Number(b.channelId));
      if (to.archived) throw new HttpError(403, 'forbidden', 'This channel is archived.');
      const threads = ids.map((id) => this.thread(id));
      for (const t of threads) {
        if (t.creator !== this.db.meId && this.me().role !== 'ADMIN') throw new HttpError(403, 'forbidden', `Only the author or an admin can move thread ${t.id}`);
        if (this.channel(t.channelId).archived) throw new HttpError(403, 'forbidden', 'This channel is archived.');
      }
      for (const t of threads) {
        if (t.channelId === to.id) continue;
        t.channelId = to.id;
        this.db.comments.filter((c) => c.threadId === t.id).forEach((c) => (c.channelId = to.id));
        this.addSystem(t, 'THREAD_MOVED', { channelId: to.id, channelName: to.name });
        this.emit('thread.updated', this.view(t));
      }
      return { ok: true, count: threads.length };
    }
    if (is('POST', /^\/workspaces\/\d+\/inbox\/mark-all-read$/)) {
      this.db.threads.forEach((t) => t.inInbox && !t.done && (t.lastReadObjIndex = t.lastObjIndex));
      this.emit('unread.updated', this.unread());
      return {};
    }
    if (is('POST', /^\/workspaces\/\d+\/inbox\/mark-all-done$/)) {
      this.db.threads.forEach((t) => t.inInbox && (t.done = true));
      this.emit('unread.updated', this.unread());
      return {};
    }
    if (is('GET', /^\/workspaces\/\d+\/mentions$/)) {
      const tag = `mention://user/${this.db.meId})`;
      const snip = (s: string) => s.replace(/\[([^\]]+)\]\(mention:\/\/\w+\/\d+\)/g, '@$1').slice(0, 140);
      const items = [
        ...this.db.threads.filter((t) => t.content.includes(tag)).map((t) => ({ targetType: 'thread' as const, targetId: t.id, threadId: t.id, channelId: t.channelId, conversationId: null, title: t.title, content: t.content, creator: t.creator, postedAt: t.postedAt })),
        ...this.db.comments.filter((c) => c.content.includes(tag) && !c.deleted).map((c) => {
          const t = this.thread(c.threadId);
          return { targetType: 'comment' as const, targetId: c.id, threadId: t.id, channelId: t.channelId, conversationId: null, title: t.title, content: c.content, creator: c.creator, postedAt: c.postedAt };
        }),
        ...this.db.messages.filter((m) => m.content.includes(tag)).map((m) => ({ targetType: 'message' as const, targetId: m.id, threadId: null, channelId: null, conversationId: m.conversationId, title: this.conversation(m.conversationId).title ?? '', content: m.content, creator: m.creator, postedAt: m.postedAt })),
      ].sort((a, z) => z.postedAt - a.postedAt);
      const ids = [...new Set(items.flatMap((i) => (i.threadId ? [i.threadId] : [])))];
      return {
        threads: ids.map((id) => this.view(this.thread(id))),
        mentions: items.map(({ content, ...i }, n) => ({ id: n + 1, ...i, snippet: snip(content), createdAt: i.postedAt })),
      };
    }
    if (is('GET', /^\/workspaces\/\d+\/search$/)) {
      const needle = (q.get('q') ?? '').toLowerCase();
      const limit = Number(q.get('limit') ?? 30);
      const offset = Number(q.get('offset') ?? 0);
      // Like the server: plain text (mentions as @Name), HTML-escaped, matches wrapped in <mark>.
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const hit = new RegExp(esc(needle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      const snippetFor = (content: string) => {
        const plain = toPlainText(content);
        const at = plain.toLowerCase().indexOf(needle);
        const start = at > 60 ? plain.lastIndexOf(' ', at - 40) + 1 : 0;
        return (start ? '…' : '') + esc(plain.slice(start, start + 160)).replace(hit, (m) => '<mark>' + m + '</mark>');
      };
      const results = needle
        ? this.db.threads
          .filter((t) => this.db.channels.find((c) => c.id === t.channelId)?.isMember && (t.title.toLowerCase().includes(needle) || t.content.toLowerCase().includes(needle)))
          .slice(offset, offset + limit)
          .map((t) => ({ kind: 'thread' as const, id: t.id, threadId: t.id, channelId: t.channelId, title: t.title, snippet: snippetFor(t.content), postedAt: t.postedAt, creator: t.creator }))
        : [];
      return { results };
    }
    if (is('GET', /^\/workspaces\/\d+\/starred$/)) return { threads: this.db.threads.filter((t) => t.starred).map((t) => this.view(t)) };

    if ((r = m(/^\/channels\/(\d+)$/)) && method === 'PATCH') {
      const c = this.channel(+r[1]);
      if ('alerts' in b && this.me().role !== 'ADMIN') throw new HttpError(403, 'forbidden', 'Only admins can change this.');
      for (const k of ['name', 'description', 'public', 'color', 'symbol', 'defaultRecipients', 'defaultGroups', 'useDefaultRecipients', 'alerts'] as const) if (k in b) Object.assign(c, { [k]: b[k] });
      if ('logoFileId' in b) c.logoUrl = b.logoFileId ? (this.logoUrls.get(String(b.logoFileId)) ?? null) : null;
      this.emit('channel.updated', c);
      return { channel: c };
    }
    if ((r = m(/^\/channels\/(\d+)$/)) && method === 'DELETE') {
      const c = this.channel(+r[1]);
      this.db.channels = this.db.channels.filter((x) => x.id !== c.id);
      this.db.threads = this.db.threads.filter((t) => t.channelId !== c.id);
      this.emit('channel.deleted', { id: c.id });
      return {};
    }
    if ((r = m(/^\/channels\/(\d+)\/members$/)) && method === 'PUT') {
      const c = this.channel(+r[1]);
      c.memberIds = [...new Set([...(b.userIds as number[]), ...(c.creator ? [c.creator] : [])])];
      c.isMember = c.memberIds.includes(this.db.meId);
      this.emit('channel.updated', c);
      return { channel: c };
    }
    if ((r = m(/^\/channels\/(\d+)\/(archive|unarchive)$/)) && method === 'POST') {
      const c = this.channel(+r[1]);
      c.archived = r[2] === 'archive';
      this.emit('channel.updated', c);
      return { channel: c };
    }
    if ((r = m(/^\/channels\/(\d+)\/notify$/)) && method === 'POST') {
      const c = this.channel(+r[1]);
      if (!c.isMember) throw new HttpError(403, 'forbidden', 'Join the channel to change this');
      if (b.level !== null && !['all', 'mentions', 'none'].includes(String(b.level))) throw new HttpError(422, 'invalid', 'level must be all, mentions, none or null');
      c.notify = (b.level ?? null) as Channel['notify'];
      return { channel: c };
    }
    if ((r = m(/^\/channels\/(\d+)\/mark-all-read$/)) && method === 'POST') {
      const c = this.channel(+r[1]);
      this.db.threads.forEach((t) => t.channelId === c.id && (t.lastReadObjIndex = t.lastObjIndex));
      this.emit('unread.updated', this.unread());
      return { ok: true };
    }
    if ((r = m(/^\/channels\/(\d+)\/auto-read$/)) && method === 'POST') {
      const c = this.channel(+r[1]);
      c.autoReadDaily = b.enabled === true;
      return { channel: c };
    }
    if ((r = m(/^\/channels\/(\d+)\/(join|leave|favorite|unfavorite)$/)) && method === 'POST') {
      const c = this.channel(+r[1]);
      if (r[2] === 'join') Object.assign(c, { isMember: true, memberIds: [...new Set([...(c.memberIds ?? []), this.db.meId])] });
      if (r[2] === 'leave') {
        if (!c.public && (c.memberIds ?? []).filter((x) => x !== this.db.meId).length === 0) throw new HttpError(409, 'last_member', 'You are the last member of this private channel; delete it instead');
        Object.assign(c, { isMember: false, favorited: false, memberIds: (c.memberIds ?? []).filter((x) => x !== this.db.meId) });
      }
      if (r[2] === 'favorite') c.favorited = true;
      if (r[2] === 'unfavorite') c.favorited = false;
      return { channel: c };
    }
    if ((r = m(/^\/polls\/(\d+)(\/votes|\/close)?$/))) {
      const id = +r[1];
      if (!this.polls.has(id)) throw new HttpError(404, 'not_found', 'Poll not found');
      if (method === 'GET' && !r[2]) return this.pollView(id, this.db.meId);
      const view = this.pollView(id, this.db.meId);
      if (r[2] === '/votes' && method === 'PUT') {
        if (view.closed) throw new HttpError(409, 'poll_closed', 'This poll has closed');
        const ids = ((b.optionIds as number[]) ?? []).filter((x) => view.options.some((o) => o.id === x));
        this.castVote(id, this.db.meId, view.multiple ? ids : ids.slice(0, 1));
        this.publishPoll(id, this.db.meId);
        return this.pollView(id, this.db.meId);
      }
      if (r[2] === '/close' && method === 'POST') {
        if (!view.closed) this.closePollNow(id);
        this.publishPoll(id);
        return this.pollView(id, this.db.meId);
      }
    }
    if ((r = m(/^\/channels\/(\d+)\/threads$/))) {
      const c = this.channel(+r[1]);
      if (method === 'GET') {
        const before = Number(q.get('before') ?? Infinity);
        const limit = Number(q.get('limit') ?? 50);
        const closed = q.get('closed');
        return { threads: this.db.threads.filter((t) => t.channelId === c.id && t.lastUpdatedAt < before && (closed === null || (closed === '1') === t.closed)).sort((a, z) => z.lastUpdatedAt - a.lastUpdatedAt).slice(0, limit).map((t) => this.view(t)) };
      }
      const title = String(b.title ?? '').trim();
      if (!title) throw new HttpError(422, 'invalid', 'Add a title.');
      const t: Thread = {
        id: Math.max(...this.db.threads.map((x) => x.id), 100) + 1, workspaceId: 1, channelId: c.id, creator: this.db.meId, title, content: String(b.content ?? ''),
        postedAt: now(), lastUpdatedAt: now(), pinned: false, closed: false, commentCount: 0, lastObjIndex: 0, attachments: (b.attachments as Attachment[]) ?? [],
        reactions: {}, participants: [this.db.meId], lastReadObjIndex: 0, inInbox: false, done: false, starred: false, snippet: String(b.content ?? ''), snippetCreator: this.db.meId,
      };
      if (b.poll) Object.assign(t, this.withPoll(b as unknown as PostInput, 'thread', t.id, { threadId: t.id }, this.db.meId), { snippet: t.content || String((b.poll as PollInput).question) });
      this.db.threads.push(t);
      this.emit('thread.created', this.view(t));
      this.previewLater(t, 'thread.updated', () => this.view(t));
      return { thread: this.view(t) };
    }
    if ((r = m(/^\/threads\/(\d+)\/github-issues$/)) && method === 'GET') return { object: 'list', data: this.linked(this.thread(+r[1])).issues, nextCursor: null };
    if ((r = m(/^\/threads\/(\d+)\/notion-pages$/)) && method === 'GET') return { object: 'list', data: this.linked(this.thread(+r[1])).pages, nextCursor: null };
    if ((r = m(/^\/threads\/(\d+)$/))) {
      const t = this.thread(+r[1]);
      if (method === 'GET') return { thread: { ...this.view(t), ...((q.get('include') ?? '').split(',').includes('triage') ? { triage: this.triageOf(t) } : {}) } };
      if (method === 'PATCH') {
        if (t.creator !== this.db.meId) throw new HttpError(403, 'forbidden', 'Only the author can edit this.');
        if (typeof b.title === 'string' && b.title !== t.title) {
          const old = t.title;
          t.title = b.title;
          this.addSystem(t, 'THREAD_TITLE_UPDATED', { oldTitle: old, newTitle: b.title });
        }
        if (typeof b.content === 'string') this.editContent(t, b.content);
        if (Array.isArray(b.attachments)) t.attachments = b.attachments as Attachment[];
        t.lastEditedAt = now();
        this.emit('thread.updated', this.view(t));
        this.previewLater(t, 'thread.updated', () => this.view(t));
        return { thread: this.view(t) };
      }
      if (method === 'DELETE') {
        if (t.creator !== this.db.meId && this.me().role !== 'ADMIN') throw new HttpError(403, 'forbidden', 'Only the author or an admin can delete this thread.');
        this.db.threads = this.db.threads.filter((x) => x !== t);
        this.db.comments = this.db.comments.filter((c) => c.threadId !== t.id);
        this.emit('thread.deleted', { id: t.id, channelId: t.channelId });
        this.emit('unread.updated', this.unread());
        return {};
      }
    }
    if ((r = m(/^\/threads\/(\d+)\/mute$/)) && method === 'POST') {
      const t = this.thread(+r[1]);
      t.mutedUntil = typeof b.until === 'number' ? b.until : null;
      this.emit('thread.updated', this.view(t));
      return { thread: this.view(t) };
    }
    if ((r = m(/^\/threads\/(\d+)\/move$/)) && method === 'POST') {
      const t = this.thread(+r[1]);
      const to = this.channel(Number(b.channelId));
      if (to.archived) throw new HttpError(403, 'forbidden', 'This channel is archived.');
      t.channelId = to.id;
      this.db.comments.filter((c) => c.threadId === t.id).forEach((c) => (c.channelId = to.id));
      this.addSystem(t, 'THREAD_MOVED', { channelId: to.id, channelName: to.name });
      this.emit('thread.updated', this.view(t));
      return { thread: this.view(t) };
    }
    if ((r = m(/^\/channels\/(\d+)\/(archive|unarchive)$/)) && method === 'POST') {
      const c = this.channel(+r[1]);
      c.archived = r[2] === 'archive';
      this.emit('channel.updated', c);
      return { channel: c };
    }
    if ((r = m(/^\/threads\/(\d+)\/(pin|unpin|close|reopen|star|unstar|done|undone|unread|read)$/)) && method === 'POST') {
      const t = this.thread(+r[1]);
      const a = r[2];
      if (a === 'pin' || a === 'unpin') {
        t.pinned = a === 'pin';
        const ch = this.channel(t.channelId);
        this.addSystem(t, a === 'pin' ? 'THREAD_PINNED' : 'THREAD_UNPINNED', { channelId: ch.id, channelName: ch.name });
      }
      if (a === 'close' || a === 'reopen') {
        t.closed = a === 'close';
        this.addSystem(t, a === 'close' ? 'THREAD_CLOSED' : 'THREAD_REOPENED');
      }
      if (a === 'star' || a === 'unstar') {
        t.starred = a === 'star';
        this.saved.delete(`thread:${t.id}`);
      }
      if (a === 'done') t.reminderAt = null;
      if (a === 'done') Object.assign(t, { done: true, inInbox: true });
      if (a === 'undone') Object.assign(t, { done: false, inInbox: true, ...(typeof b.reminderAt === 'number' ? { reminderAt: b.reminderAt } : {}) });
      if (a === 'unread') Object.assign(t, { lastReadObjIndex: typeof b.objIndex === 'number' ? Math.max(-1, b.objIndex - 1) : Math.max(-1, t.lastObjIndex - 1), inInbox: true, done: false });
      if (a === 'read') t.lastReadObjIndex = typeof b.objIndex === 'number' ? Math.max(t.lastReadObjIndex ?? -1, b.objIndex) : t.lastObjIndex;
      this.emit('unread.updated', this.unread());
      return a === 'read' ? {} : { thread: this.view(t) };
    }
    if ((r = m(/^\/threads\/(\d+)\/comments$/))) {
      const t = this.thread(+r[1]);
      if (method === 'GET') {
        const after = q.get('afterObjIndex');
        const before = q.get('beforeObjIndex');
        const limit = Math.min(500, Number(q.get('limit') ?? 100));
        const rows = this.db.comments.filter((c) => c.threadId === t.id && (after === null || c.objIndex > Number(after)) && (before === null || c.objIndex < Number(before))).filter((c) => !c.deleted || q.get('includeDeleted') === '1').sort((a, z) => a.objIndex - z.objIndex).map((c) => (c.deleted ? ({ id: c.id, objIndex: c.objIndex, creator: c.creator, postedAt: c.postedAt, mask: c.mask ?? null, deleted: true } as unknown as Comment) : c));
        const withFollowUps = (c: Comment) => ((c as { deleted?: boolean }).deleted ? c : { ...c, followUps: this.followUpsOn('comment', c.id) });
        return { comments: (before !== null && after === null ? rows.slice(-limit) : rows.slice(0, limit)).map(withFollowUps) };
      }
      return { comment: this.addComment(t, b as unknown as PostInput, this.db.meId) };
    }
    if ((r = m(/^\/comments\/(\d+)$/))) {
      const c = this.db.comments.find((x) => x.id === +r![1] && !x.deleted);
      if (!c) throw new HttpError(404, 'not_found', 'That comment was deleted.');
      if (c.creator !== this.db.meId && !(method === 'DELETE' && this.me().role === 'ADMIN')) throw new HttpError(403, 'forbidden', 'Only the author can change this.');
      if (method === 'PATCH') {
        if (typeof b.content === 'string') this.editContent(c, b.content);
        if (Array.isArray(b.attachments)) c.attachments = b.attachments as Attachment[];
        c.lastEditedAt = now();
        this.emit('comment.updated', c);
        this.previewLater(c, 'comment.updated', () => c);
        return { comment: c };
      }
      if (method === 'DELETE') {
        c.deleted = true;
        this.thread(c.threadId).commentCount--;
        this.emit('comment.deleted', { id: c.id, threadId: c.threadId });
        return {};
      }
    }
    if ((r = m(/^\/conversations\/(\d+)$/)) && method === 'GET') return { conversation: this.conversation(+r[1]) };
    if ((r = m(/^\/conversations\/(\d+)$/)) && method === 'PATCH') {
      const c = this.conversation(+r[1]);
      const next = typeof b.title === 'string' && b.title.trim() ? b.title.trim() : null;
      if ((c.title ?? null) !== next) {
        const old = c.title;
        c.title = next;
        if (!next) this.addConvSystem(c, 'TITLE_REMOVED', { oldTitle: old });
        else if (old) this.addConvSystem(c, 'TITLE_CHANGED', { oldTitle: old, newTitle: next });
        else this.addConvSystem(c, 'TITLE_SET', { title: next });
      }
      this.emit('conversation.updated', c);
      return { conversation: c };
    }
    if ((r = m(/^\/conversations\/(\d+)\/users$/)) && method === 'POST') {
      const c = this.conversation(+r[1]);
      for (const uid of (b.userIds as number[]) ?? []) {
        if (c.userIds.includes(uid)) continue;
        c.userIds = [...c.userIds, uid];
        this.addConvSystem(c, 'USER_ADDED', { userId: uid, userName: this.db.users.find((u) => u.id === uid)?.name });
      }
      withKind(c);
      this.emit('conversation.updated', c);
      return { conversation: c };
    }
    if ((r = m(/^\/conversations\/(\d+)\/users\/(\d+)$/)) && method === 'DELETE') {
      const c = this.conversation(+r[1]);
      const uid = +r[2];
      const self = uid === this.db.meId;
      if (self) this.addConvSystem(c, 'USER_LEFT', {});
      else this.addConvSystem(c, 'USER_REMOVED', { userId: uid, userName: this.db.users.find((u) => u.id === uid)?.name });
      c.userIds = c.userIds.filter((x) => x !== uid);
      withKind(c);
      this.emit('conversation.updated', self ? { ...c, removed: true } : c);
      return {};
    }
    if ((r = m(/^\/conversations\/(\d+)\/(archive|unarchive)$/)) && method === 'POST') {
      const c = this.conversation(+r[1]);
      c.archived = r[2] === 'archive';
      this.emit('conversation.updated', c);
      this.emit('unread.updated', this.unread());
      return { conversation: c };
    }
    if ((r = m(/^\/conversations\/(\d+)\/mute$/)) && method === 'POST') {
      const c = this.conversation(+r[1]);
      c.mutedUntil = typeof b.until === 'number' ? b.until : null;
      this.emit('conversation.updated', c);
      this.emit('unread.updated', this.unread());
      return { conversation: c };
    }
    if ((r = m(/^\/conversations\/(\d+)\/unread$/)) && method === 'POST') {
      const c = this.conversation(+r[1]);
      c.lastReadObjIndex = Math.max(-1, (typeof b.objIndex === 'number' ? b.objIndex : c.lastObjIndex) - 1);
      this.emit('unread.updated', this.unread());
      return { conversation: c };
    }
    if ((r = m(/^\/conversations\/(\d+)\/read$/)) && method === 'POST') {
      const c = this.conversation(+r[1]);
      c.lastReadObjIndex = c.lastObjIndex;
      this.emit('unread.updated', this.unread());
      return {};
    }
    if ((r = m(/^\/conversations\/(\d+)\/messages$/))) {
      const c = this.conversation(+r[1]);
      if (method === 'GET') {
        const after = q.get('afterObjIndex');
        const before = q.get('beforeObjIndex');
        const limit = Math.min(200, Number(q.get('limit') ?? 100));
        const tomb = q.get('includeDeleted') === '1';
        const rows = this.db.messages.filter((x) => x.conversationId === c.id && (tomb || !x.deleted) && (after === null || x.objIndex > Number(after)) && (before === null || x.objIndex < Number(before))).sort((a, z) => a.objIndex - z.objIndex);
        const page = after === null ? rows.slice(-limit) : rows.slice(0, limit);
        return { messages: page.map((x) => (x.deleted ? { id: x.id, objIndex: x.objIndex, deleted: true } : { ...x, followUps: this.followUpsOn('message', x.id) })) };
      }
      return { message: this.addMessage(c, b as unknown as PostInput, this.db.meId) };
    }
    if ((r = m(/^\/messages\/(\d+)$/))) {
      const msg = this.db.messages.find((x) => x.id === +r![1]);
      if (!msg) throw new HttpError(404, 'not_found', 'That message was deleted.');
      if (method === 'PATCH') {
        this.editContent(msg, String(b.content));
        msg.lastEditedAt = now();
        this.emit('message.updated', msg);
        this.previewLater(msg, 'message.updated', () => msg);
        return { message: msg };
      }
      if (method === 'DELETE') {
        msg.deleted = true;
        this.emit('message.deleted', { id: msg.id, conversationId: msg.conversationId });
        return {};
      }
    }
    if ((r = m(/^\/(threads|comments|messages)\/(\d+)\/link-preview$/)) && (method === 'POST' || method === 'DELETE')) {
      const kind = r[1] === 'threads' ? 'thread' : r[1] === 'comments' ? 'comment' : 'message';
      const pool: (PreviewPost & { id: number; creator: number | null })[] = kind === 'thread' ? this.db.threads : kind === 'comment' ? this.db.comments : this.db.messages;
      const post = pool.find((x) => x.id === +r![2]);
      if (!post) throw new HttpError(404, 'not_found', 'Not found');
      if (post.creator !== this.db.meId && this.me().role !== 'ADMIN') throw new HttpError(403, 'forbidden', 'Only the author or an admin can change this link preview');
      const key = kind + ':' + post.id;
      if (method === 'DELETE') {
        if (!post.linkPreview && !this.removedPreviews.has(key)) throw new HttpError(404, 'not_found', 'This post has no link preview');
        if (post.linkPreview) this.removedPreviews.set(key, post.linkPreview);
        post.linkPreview = null;
      } else {
        const back = this.removedPreviews.get(key);
        if (back) post.linkPreview = back;
        this.removedPreviews.delete(key);
      }
      const out = kind === 'thread' ? this.view(post as unknown as Thread) : post;
      this.emit(kind + '.updated', out);
      return { [kind]: out };
    }
    if (path === '/reactions' && (method === 'POST' || method === 'DELETE')) {
      const obj = this.reactionTarget(String(b.targetType), Number(b.targetId));
      const emoji = String(b.emoji);
      const users = obj.reactions[emoji] ?? [];
      const next: Reactions = { ...obj.reactions };
      const list = method === 'POST' ? [...new Set([...users, this.db.meId])] : users.filter((x) => x !== this.db.meId);
      if (list.length) next[emoji] = list;
      else delete next[emoji];
      obj.reactions = next;
      this.emit('reaction.updated', { targetType: b.targetType, targetId: b.targetId, reactions: next });
      return { reactions: next };
    }
    throw new HttpError(404, 'not_found', `No mock for ${method} ${path}`);
  }

  me() {
    return this.db.users.find((u) => u.id === this.db.meId)!;
  }

  channel(id: number) {
    const c = this.db.channels.find((x) => x.id === id);
    if (!c) throw new HttpError(404, 'not_found', "That channel doesn't exist.");
    return c;
  }

  thread(id: number) {
    const t = this.db.threads.find((x) => x.id === id);
    if (!t) throw new HttpError(404, 'not_found', "That thread doesn't exist or was deleted.");
    return t;
  }

  conversation(id: number) {
    const c = this.db.conversations.find((x) => x.id === id && x.userIds.includes(this.db.meId));
    if (!c) throw new HttpError(404, 'not_found', "That conversation doesn't exist.");
    return withKind(c);
  }

  // What GET /threads/:id?include=triage answers: null unless in my Inbox and not done.
  private triageOf(t: Thread): Thread['triage'] | null {
    if (!t.inInbox || t.done) return null;
    const v = this.view(t);
    if (v.triage) return v.triage;
    const mentioned = mentionedUserIds(t.content, this.db.groups).includes(this.db.meId);
    const read = (t.lastReadObjIndex ?? -1) >= t.lastObjIndex;
    if (mentioned) return { reason: 'mention', bucket: read ? 'low' : 'needs_you', signals: read ? ['read'] : ['open_mention'], why: 'Mentions you', quiet: false, source: 'rules' };
    const mine = t.creator === this.db.meId;
    return read
      ? { reason: mine ? 'your_thread' : 'participant', bucket: 'low', signals: ['read'], why: 'Read', quiet: false, source: 'rules' }
      : { reason: mine ? 'your_thread' : 'participant', bucket: 'worth_reading', signals: [mine ? 'your_thread' : 'participant'], why: 'In a thread you are in', quiet: false, source: 'rules' };
  }

  // The demo's GitHub issue and Notion page, on the import performance thread.
  private linked(t: Thread): { issues: unknown[]; pages: unknown[] } {
    if (!t.title.startsWith('Import performance')) return { issues: [], pages: [] };
    return {
      issues: [{ object: 'github_issue', id: 1, threadId: t.id, commentId: null, repo: 'acme/importer', number: 142, url: 'https://github.com/acme/importer/issues/142',
        title: 'Stream the parser and hash attachments in a worker pool', state: 'open', stateReason: null, checkedAt: now(), createdBy: this.db.meId, createdAt: now() - 2 * 86400 }],
      pages: [{ object: 'notion_page_link', commentId: 900001, url: 'https://www.notion.so/acme/Import-performance-notes', title: 'Import performance: notes and plan',
        destination: 'Engineering notes', savedBy: this.db.meId, savedAt: now() - 86400 }],
    };
  }

  view(t: Thread): Thread {
    const assigned = this.followUps.filter((f) => f.threadId === t.id && f.assigneeId === this.db.meId && f.state === 'open').map((f) => this.decorate(f));
    return {
      ...t,
      followUps: this.followUpsOn('thread', t.id),
      ...(assigned.length ? { assignedFollowUps: assigned, triage: { reason: 'assigned', bucket: 'needs_you', signals: ['assigned'], why: 'Assigned to you', quiet: false, source: 'rules' } } : {}),
    };
  }

  private reactionTarget(type: string, id: number): { reactions: Reactions } {
    const pool: { id: number; reactions: Reactions }[] = type === 'thread' ? this.db.threads : type === 'comment' ? this.db.comments : this.db.messages;
    const o = pool.find((x) => x.id === id);
    if (!o) throw new HttpError(404, 'not_found', 'That item was deleted.');
    return o;
  }

  unread() {
    const visible = this.db.threads.filter((t) => this.db.channels.find((c) => c.id === t.channelId)?.isMember);
    const channels: Record<string, number> = {};
    for (const t of visible) if ((t.lastReadObjIndex ?? -1) < t.lastObjIndex) channels[t.channelId] = (channels[t.channelId] ?? 0) + 1;
    return {
      inbox: this.db.threads.filter((t) => t.inInbox && !t.done && (t.lastReadObjIndex ?? -1) < t.lastObjIndex).length,
      messages: this.db.conversations.filter((c) => c.userIds.includes(this.db.meId) && !c.archived && showsUnread(c, now())).length,
      channels,
    };
  }

  addComment(t: Thread, input: PostInput, creator: number): Comment {
    if (creator === this.db.meId && String(input.content ?? '').startsWith('[fail]') && !this.failedOnce.has(input.content)) {
      this.failedOnce.add(input.content);
      throw new HttpError(503, 'unavailable', "Couldn't post the comment.");
    }
    if (!String(input.content ?? '').trim() && !(input.attachments ?? []).length && !input.poll) throw new HttpError(422, 'invalid', 'Write something first.');
    const c: Comment = {
      id: Math.max(5000, ...this.db.comments.map((x) => x.id)) + 1, threadId: t.id, channelId: t.channelId, workspaceId: 1, creator,
      content: input.content, postedAt: now(), objIndex: t.lastObjIndex + 1, attachments: input.attachments ?? [], reactions: {},
      recipients: input.recipients ?? [], conclusion: input.threadAction === 'close', summary: !!input.summary,
    };
    Object.assign(c, this.withPoll(input, 'comment', c.id, { threadId: t.id }, creator));
    this.db.comments.push(c);
    t.lastObjIndex = c.objIndex;
    t.commentCount++;
    t.lastUpdatedAt = c.postedAt;
    t.snippet = c.content;
    t.snippetCreator = creator;
    t.participants = [...new Set([...(t.participants ?? []), creator])];
    const notifyMe = creator !== this.db.meId && ((t.participants ?? []).includes(this.db.meId) || mentionedUserIds(c.content, this.db.groups).includes(this.db.meId) || (input.recipients ?? []).includes(this.db.meId));
    if (creator === this.db.meId) t.lastReadObjIndex = c.objIndex;
    if (notifyMe) Object.assign(t, { inInbox: true, done: false });
    this.emit('comment.created', c);
    this.previewLater(c, 'comment.updated', () => c);
    if (input.threadAction === 'close' || input.threadAction === 'reopen') {
      t.closed = input.threadAction === 'close';
      this.addSystem(t, input.threadAction === 'close' ? 'THREAD_CLOSED' : 'THREAD_REOPENED', {}, creator);
    }
    this.emit('thread.updated', this.view(t));
    this.emit('unread.updated', this.unread());
    return c;
  }

  addSystem(t: Thread, type: string, extra: Record<string, unknown> = {}, by: number = this.db.meId): Comment {
    const who = this.db.users.find((u) => u.id === by)!;
    const c: Comment = {
      id: Math.max(5000, ...this.db.comments.map((x) => x.id)) + 1, threadId: t.id, channelId: t.channelId, workspaceId: 1, creator: by,
      content: '', postedAt: now(), objIndex: t.lastObjIndex + 1, attachments: [], reactions: {},
      systemMessage: { type, initiatorId: by, initiatorName: who.name, ...extra },
    };
    this.db.comments.push(c);
    t.lastObjIndex = c.objIndex;
    t.commentCount++;
    t.lastUpdatedAt = c.postedAt;
    if (by === this.db.meId) t.lastReadObjIndex = c.objIndex;
    this.emit('comment.created', c);
    return c;
  }

  addConvSystem(c: Conversation, type: string, extra: Record<string, unknown>): void {
    const me = this.db.users.find((u) => u.id === this.db.meId)!;
    const msg: Message = {
      id: Math.max(90000, ...this.db.messages.map((x) => x.id)) + 1, conversationId: c.id, workspaceId: 1, creator: me.id, content: '',
      postedAt: now(), objIndex: c.lastObjIndex + 1, attachments: [], reactions: {},
      systemMessage: { type, initiatorId: me.id, initiatorName: me.name, ...extra },
    };
    this.db.messages.push(msg);
    Object.assign(c, { lastObjIndex: msg.objIndex, lastActiveAt: msg.postedAt, lastReadObjIndex: msg.objIndex });
    this.emit('message.created', msg);
  }

  addMessage(c: Conversation, input: PostInput, creator: number): Message {
    if (creator === this.db.meId && String(input.content ?? '').startsWith('[fail]') && !this.failedOnce.has(input.content)) {
      this.failedOnce.add(input.content);
      throw new HttpError(503, 'unavailable', "Couldn't send the message.");
    }
    if (!String(input.content ?? '').trim() && !(input.attachments ?? []).length && !input.poll) throw new HttpError(422, 'invalid', 'Write something first.');
    const msg: Message = {
      id: Math.max(90000, ...this.db.messages.map((x) => x.id)) + 1, conversationId: c.id, workspaceId: 1, creator, content: input.content,
      postedAt: now(), objIndex: c.lastObjIndex + 1, attachments: input.attachments ?? [], reactions: {},
    };
    Object.assign(msg, this.withPoll(input, 'message', msg.id, { conversationId: c.id }, creator));
    this.db.messages.push(msg);
    Object.assign(c, { lastObjIndex: msg.objIndex, lastActiveAt: msg.postedAt, snippet: msg.content, snippetCreator: creator });
    if (creator === this.db.meId) c.lastReadObjIndex = msg.objIndex;
    this.emit('message.created', msg);
    this.previewLater(msg, 'message.updated', () => msg);
    this.emit('unread.updated', this.unread());
    return msg;
  }
}
