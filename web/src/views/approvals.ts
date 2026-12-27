import type { Approval, ApprovalPolicy, ApprovalPolicyKind, ApprovalStatus, Approvers, GatedCommand, Id } from '../api/types.ts';
import { formatList, t } from '../i18n/index.ts';

// Where an approval card opens. The server builds the push URL the same way.
export const approvalPath = (ws: Id, id: Id) => `/w/${ws}/approvals/${id}`;

export type ApprovalPreview =
  | { kind: 'post'; action: 'comment' | 'thread' | 'message' | 'edit'; title: string | null; content: string; attachments: number; poll?: { question: string; options: string[] } }
  | { kind: 'move'; threadId: Id | null; fromChannelId: Id | null; toChannelId: Id | null }
  | { kind: 'action'; text: string; details: string[]; body?: string }
  | { kind: 'command'; json: string };

// What each kind of policy makes agents ask about, and where it can sit (the server's KIND_SCOPES).
// label is the menu entry; action is the same thing as it reads inside a sentence, so no language
// has to lowercase a noun.
export const POLICY_KINDS: Record<ApprovalPolicyKind, { label: string; action: string; place: boolean; workspace: boolean }> = {
  agent_post: { get label() { return t('approvals.posting'); }, get action() { return t('approvals.actionPosting'); }, place: true, workspace: false },
  agent_delete: { get label() { return t('approvals.deleting'); }, get action() { return t('approvals.actionDeleting'); }, place: true, workspace: true },
  agent_move: { get label() { return t('approvals.movingThreads'); }, get action() { return t('approvals.actionMovingThreads'); }, place: true, workspace: true },
  agent_channel: { get label() { return t('approvals.changingChannels'); }, get action() { return t('approvals.actionChangingChannels'); }, place: true, workspace: true },
  agent_invite: { get label() { return t('approvals.addingPeople'); }, get action() { return t('approvals.actionAddingPeople'); }, place: false, workspace: true },
};

type PolicyPlace = Pick<ApprovalPolicy, 'kind' | 'channelId' | 'conversationId'>;

function policyWhere(p: PolicyPlace, channelLabel: (id: Id) => string): string {
  if (p.channelId != null) return t('admin.approvalPolicies.inPlace', { place: channelLabel(p.channelId) });
  return p.conversationId != null ? t('admin.approvalPolicies.inAConversation') : t('admin.approvalPolicies.anywhere');
}

export const policyAddedText = (p: PolicyPlace, channelLabel: (id: Id) => string) =>
  t('admin.approvalPolicies.agentsNowAskBefore', { action: POLICY_KINDS[p.kind].action, where: policyWhere(p, channelLabel) });

export const policyRemoveTitle = (p: PolicyPlace, channelLabel: (id: Id) => string) =>
  t('admin.approvalPolicies.stopAskingAboutIn', { action: POLICY_KINDS[p.kind].action, where: policyWhere(p, channelLabel) });

type Names = { channel: (id: Id | null) => string; user: (id: Id) => string };
const defaultNames: Names = { channel: (id) => (id == null ? t('approvals.aChannel') : t('approvals.channelId', { id })), user: (id) => t('approvals.userId', { id }) };
const num = (v: unknown) => (typeof v === 'number' ? v : null);
const people = (n: number) => t('approvals.people', { count: n });
const threads = (n: number) => t('approvals.threads', { count: n });

const FIELD_TEXT: Record<string, string> = { get name() { return t('approvals.name'); }, get description() { return t('approvals.description'); }, get public() { return t('approvals.public'); }, get color() { return t('approvals.colour'); }, get icon() { return t('approvals.icon'); } };
const fieldValue = (v: unknown) => (typeof v === 'boolean' ? (v ? t('approvals.yes') : t('approvals.no')) : typeof v === 'string' ? v : JSON.stringify(v));

// A sentence for the non-posting operations a policy can gate, from the stored command.
function actionPreview(c: GatedCommand, names: Names): { text: string; details: string[]; body?: string } | null {
  const params = c.params ?? {};
  const body = (c.body ?? {}) as Record<string, unknown>;
  const channel = names.channel(num(params.id));
  switch (c.operationId) {
    case 'deleteThread': return { text: t('approvals.deleteTheThread'), details: [] };
    case 'deleteComment': return { text: t('approvals.deleteAComment'), details: [] };
    case 'deleteMessage': return { text: t('approvals.deleteAMessage'), details: [] };
    case 'archiveChannel': return { text: t('approvals.archive', { channel }), details: [] };
    case 'unarchiveChannel': return { text: t('approvals.unarchive', { channel }), details: [] };
    case 'updateChannel':
      return { text: t('approvals.change', { channel }), details: Object.entries(body).map(([k, v]) => (FIELD_TEXT[k] ?? k) + ': ' + fieldValue(v)) };
    case 'setChannelMembers': {
      const ids = Array.isArray(body.userIds) ? body.userIds.filter((x): x is number => typeof x === 'number') : [];
      return { text: t('approvals.setTheMembersOf', { channel, plural: people(ids.length) }), details: ids.map(names.user) };
    }
    case 'bulkMoveThreads': {
      const n = Array.isArray(body.threadIds) ? body.threadIds.length : 0;
      return { text: t('approvals.moveTo', { plural: threads(n), channel: names.channel(num(body.channelId)) }), details: [] };
    }
    // Everything GitHub would publish: the repository, the title, where in the thread it comes from
    // and the whole description, exactly as stored.
    case 'createThreadGithubIssue': {
      const commentId = num(body.commentId);
      return {
        text: t('approvals.createGithubIssue', { repo: typeof body.repo === 'string' ? body.repo : '' }),
        details: [
          t('approvals.issueTitle', { title: typeof body.title === 'string' ? body.title : '' }),
          commentId ? t('approvals.issueFromComment', { id: commentId }) : t('approvals.issueFromThread'),
        ],
        body: typeof body.body === 'string' ? body.body : '',
      };
    }
    // The command holds only the thread: the notes are drafted from it, and sent to the channel's
    // Notion destination, when the approved call runs.
    case 'saveThreadToNotion':
      return { text: t('approvals.saveToNotion'), details: [t('approvals.notionWhere', { channel: names.channel(num(c.target?.channelId)) }), t('approvals.notionWhat')] };
    case 'addConversationUsers': {
      const ids = Array.isArray(body.userIds) ? body.userIds.filter((x): x is number => typeof x === 'number') : [];
      return { text: t('approvals.addToTheConversation', { plural: people(ids.length) }), details: ids.map(names.user) };
    }
    default: return null;
  }
}

const ACTIONS: Record<string, 'comment' | 'thread' | 'message' | 'edit'> = {
  createComment: 'comment', createThread: 'thread', createMessage: 'message', updateComment: 'edit', updateThread: 'edit', updateMessage: 'edit',
};

// The poll a post would carry, or undefined.
function pollOf(raw: unknown): { question: string; options: string[] } | undefined {
  const p = raw as { question?: unknown; options?: unknown } | null | undefined;
  return p && typeof p.question === 'string' && Array.isArray(p.options) ? { question: p.question, options: p.options.map(String) } : undefined;
}

// The card shows the stored command, never the agent's own description of it, so what a person
// approves is exactly what gets posted.
export function approvalPreview(a: Pick<Approval, 'kind' | 'command'>, names: Names = defaultNames): ApprovalPreview {
  if (a.kind === 'gated') {
    const c = a.command as GatedCommand | null;
    if (c?.operationId === 'moveThread') {
      const num = (v: unknown) => (typeof v === 'number' ? v : null);
      return { kind: 'move', threadId: num(c.params?.id), fromChannelId: num(c.from?.channelId), toChannelId: num((c.body as { channelId?: unknown } | null)?.channelId) };
    }
    const action = c ? ACTIONS[c.operationId] : undefined;
    if (action && c?.body) {
      return {
        kind: 'post',
        action,
        title: (action === 'thread' || action === 'edit') && typeof c.body.title === 'string' ? c.body.title : null,
        content: typeof c.body.content === 'string' ? c.body.content : '',
        attachments: Array.isArray(c.body.attachments) ? c.body.attachments.length : 0,
        poll: pollOf(c.body.poll),
      };
    }
    // These calls name only an id; the text they'd post is stored beside it, and the approval stops
    // working if that text changes.
    if (c?.post) return { kind: 'post', action: 'thread', title: c.post.title, content: c.post.content, attachments: c.post.attachments.length, poll: pollOf(c.post.poll) };
    const described = c ? actionPreview(c, names) : null;
    if (described) return { kind: 'action', ...described };
  }
  return { kind: 'command', json: JSON.stringify(a.command, null, 2) ?? 'null' };
}

// Every rule has to name the person: a move between two gated channels needs an approver of both.
export function canDecide(a: Pick<Approval, 'status' | 'requestedBy' | 'approvers' | 'approverRules'>, me: { id?: Id; admin: boolean; groupIds: readonly Id[] }): boolean {
  const id = me.id;
  if (a.status !== 'pending' || id === undefined || id === a.requestedBy) return false;
  return (a.approverRules ?? [a.approvers]).every((r) => r.users.includes(id) || r.groups.some((g) => me.groupIds.includes(g)) || (r.admins && me.admin));
}

export const STATUS_TEXT: Record<ApprovalStatus, string> = {
  get pending() { return t('approvals.waitingForApproval'); },
  get approved() { return t('approvals.approved'); },
  get denied() { return t('approvals.denied'); },
  get expired() { return t('approvals.expired'); },
  get cancelled() { return t('approvals.withdrawn'); },
  get executing() { return t('approvals.running'); },
  get executed() { return t('approvals.done'); },
  get failed() { return t('approvals.couldnTRun'); },
};

function ruleText(r: Approvers, name: (id: Id) => string | undefined, groupName: (id: Id) => string | undefined): string {
  const parts = [
    ...r.users.map((id) => name(id) ?? t('approvals.someoneLower')),
    ...r.groups.map((id) => groupName(id) ?? t('approvals.aGroup')),
    ...(r.admins ? [t('approvals.anyAdminLower')] : []),
  ];
  if (!parts.length) return t('approvals.anyAdmin');
  if (parts.length === 1) return parts[0]!;
  return formatList(parts, 'disjunction');
}

export function approversText(a: Pick<Approval, 'approvers'> & { approverRules?: Approvers[] }, name: (id: Id) => string | undefined, groupName: (id: Id) => string | undefined): string {
  const rules = a.approverRules ?? [a.approvers];
  return rules.map((r) => ruleText(r, name, groupName)).join(t('approvals.alsoSeparator'));
}

// One line under the card: who decided and what happened, or how long is left.
export function statusLine(a: Pick<Approval, 'status' | 'decidedBy' | 'expiresAt' | 'result'> & Partial<Pick<Approval, 'command'>>, name: (id: Id) => string | undefined, nowSec: number): string {
  const by = a.decidedBy != null ? t('approvals.by', { name: name(a.decidedBy) ?? t('approvals.someoneLower') }) : '';
  switch (a.status) {
    case 'pending': {
      const left = a.expiresAt - nowSec;
      if (left <= 0) return t('approvals.expired');
      return t('approvals.waitingForApprovalExpires', { value: left >= 3600 ? t('approvals.hoursShort', { count: Math.round(left / 3600) }) : t('approvals.minutesShort', { count: Math.max(1, Math.round(left / 60)) }) });
    }
    case 'failed': {
      const detail = (a.result as { problem?: { detail?: string } } | null)?.problem?.detail;
      return t('approvals.approvedButItCouldn', { by, value: detail ? t('approvals.failedDetail', { detail }) : '' });
    }
    case 'executed':
      return t('approvals.approved2', { by, value: (ACTIONS[(a.command as GatedCommand | null)?.operationId ?? ''] || a.command === undefined ? t('approvals.postedSuffix') : t('approvals.doneSuffix')) });
    case 'approved':
    case 'executing':
      return t('approvals.approved3', { by });
    case 'denied':
      return t('approvals.denied2', { by });
    default:
      return STATUS_TEXT[a.status];
  }
}

export const isOpen = (a: Pick<Approval, 'status'>) => a.status === 'pending';