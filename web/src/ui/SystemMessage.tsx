import { t, type MessageKey } from '../i18n/index.ts';
export interface SystemMessageData {
  type?: string;
  initiatorName?: string;
  channelName?: string;
  oldTitle?: string;
  newTitle?: string;
  title?: string;
  userName?: string;
  integrationName?: string;
  redacted?: boolean;
  [key: string]: unknown;
}

export type Segment = { text: string; strong?: boolean };

const s = (v: unknown, fallback: string) => (typeof v === 'string' && v ? v : fallback);

// Fills a catalog sentence's {name} slots with bold or plain segments, so each language orders them itself.
function sentence(key: MessageKey, slots: Record<string, Segment>): Segment[] {
  return t(key)
    .split(/(\{\w+\})/)
    .map((piece): Segment | null => {
      const slot = /^\{(\w+)\}$/.exec(piece);
      if (slot) return slots[slot[1]!] ?? { text: piece };
      return piece ? { text: piece } : null;
    })
    .filter((p): p is Segment => p !== null);
}

export function systemMessageSegments(sm: SystemMessageData | null | undefined): Segment[] | null {
  if (!sm || typeof sm.type !== 'string') return null;
  const f = (camel: string, snake: string) => sm[camel] ?? sm[snake];
  const who = { text: s(f('initiatorName', 'initiator_name'), t('ui.systemMessage.someone')), strong: true };
  const ch = { text: '#' + s(f('channelName', 'channel_name'), t('ui.systemMessage.channelFallback')), strong: true };
  const from = { text: '“' + s(f('oldTitle', 'old_title'), '') + '”', strong: true };
  const to = { text: '“' + s(f('newTitle', 'new_title') ?? sm.title, '') + '”', strong: true };
  const person = { text: s(f('userName', 'user_name'), t('ui.systemMessage.personFallback')), strong: true };
  const integrationName = s(f('integrationName', 'integration_name'), '');
  const integration = { text: integrationName, strong: true };
  // With no name, each language says "an integration" in its own sentence rather than "the  integration".
  const named = (key: MessageKey, unnamed: MessageKey, slots: Record<string, Segment>) => sentence(integrationName ? key : unnamed, slots);
  switch (sm.type) {
    case 'THREAD_CLOSED': return sentence('ui.systemMessage.threadClosed', { who });
    case 'THREAD_REOPENED': return sentence('ui.systemMessage.threadReopened', { who });
    case 'THREAD_MOVED': return sm.redacted ? sentence('ui.systemMessage.threadMovedRedacted', { who }) : sentence('ui.systemMessage.threadMoved', { who, channel: ch });
    case 'THREAD_TITLE_UPDATED':
    case 'THREAD_RENAMED': return sentence('ui.systemMessage.threadRenamed', { who, from, to });
    case 'THREAD_PINNED': return sm.redacted ? sentence('ui.systemMessage.threadPinnedRedacted', { who }) : sentence('ui.systemMessage.threadPinned', { who, channel: ch });
    case 'THREAD_UNPINNED': return sm.redacted ? sentence('ui.systemMessage.threadUnpinnedRedacted', { who }) : sentence('ui.systemMessage.threadUnpinned', { who, channel: ch });
    case 'TITLE_CHANGED':
    case 'CONVERSATION_TITLE_CHANGED': return sentence('ui.systemMessage.conversationRenamed', { who, from, to });
    case 'TITLE_SET':
    case 'CONVERSATION_TITLE_SET': return sentence('ui.systemMessage.conversationTitleSet', { who, to });
    case 'TITLE_REMOVED':
    case 'CONVERSATION_TITLE_REMOVED': return sentence('ui.systemMessage.conversationTitleRemoved', { who });
    case 'USER_ADDED':
    case 'CONVERSATION_USER_ADDED': return sentence('ui.systemMessage.userAdded', { who, person });
    case 'USER_REMOVED':
    case 'CONVERSATION_USER_REMOVED': return sentence('ui.systemMessage.userRemoved', { who, person });
    case 'USER_LEFT':
    case 'CONVERSATION_USER_LEFT': return sentence('ui.systemMessage.userLeft', { who });
    case 'USER_NOT_FOUND':
    case 'CONVERSATION_USER_NOT_FOUND': return [{ text: t('ui.systemMessage.looksLikeThatPerson') }];
    case 'REFERENCE': return sm.redacted ? [{ text: t('ui.systemMessage.someoneReferencedThisIn') }] : sentence('ui.systemMessage.referenced', { who });
    case 'THREAD_REFERENCE': return [...sentence('ui.systemMessage.threadReferenced', { who }), ...(sm.target_thread_title ? [{ text: ' · ' }, { text: s(sm.target_thread_title, ''), strong: true }] : [])];
    case 'INTEGRATION_INSTALLED': return named('ui.systemMessage.integrationInstalled', 'ui.systemMessage.integrationInstalledUnnamed', { who, integration });
    case 'INTEGRATION_UNINSTALLED': return named('ui.systemMessage.integrationUninstalled', 'ui.systemMessage.integrationUninstalledUnnamed', { who, integration });
    case 'INTEGRATION_PAUSED': return named('ui.systemMessage.integrationPaused', 'ui.systemMessage.integrationPausedUnnamed', { integration });
    case 'INTEGRATION_REACTIVATED': return named('ui.systemMessage.integrationReactivated', 'ui.systemMessage.integrationReactivatedUnnamed', { integration });
    case 'AGENT_DISPATCH_STOPPED': {
      const agent = { text: s(sm.agentName ?? sm.initiatorName, t('ui.systemMessage.anAgent')), strong: true };
      return sm.reason === 'rate'
        ? sentence('ui.systemMessage.agentRate', { agent })
        : sentence('ui.systemMessage.agentChain', { agent });
    }
    case 'GITHUB_ISSUE': return sentence('ui.systemMessage.githubIssue', { who, issue: { text: s(sm.repo, '') + '#' + (typeof sm.number === 'number' ? sm.number : ''), strong: true } });
    case 'NOTION_SAVED': return sentence('ui.systemMessage.notionSaved', { who });
    case 'GENERAL_THREAD_CREATED': return [{ text: t('ui.systemMessage.thisGeneralThreadIs') }];
    default: return null;
  }
}

export function systemMessageText(sm: SystemMessageData | null | undefined): string | null {
  return systemMessageSegments(sm)?.map((p) => p.text).join('') ?? null;
}

export function SystemMessage({ data, id }: { data: SystemMessageData | null | undefined; id?: string }) {
  const parts = systemMessageSegments(data);
  if (!parts) return null;
  return (
    <div id={id} className="system-message" role="note">
      <p>{parts.map((p, i) => (p.strong ? <strong key={i}>{p.text}</strong> : <span key={i}>{p.text}</span>))}</p>
    </div>
  );
}
