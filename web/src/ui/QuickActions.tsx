import type { Id } from '../api/types.ts';
import { AuthorBadge, badgeText } from './AiBadge.tsx';
import { Avatar } from './Avatar.tsx';
import { ChannelIcon, Icon } from './Icon.tsx';
import type { Channel } from '../api/types.ts';
import { t } from '../i18n/index.ts';

export type QuickActionId = 'mention' | 'channel' | 'thread' | 'image' | 'quote' | 'code' | 'poll';

export const QUICK_ACTIONS: { id: QuickActionId; label: string; words: string }[] = [
  { id: 'mention', get label() { return t('ui.quickActions.mentionSomeone'); }, get words() { return t('ui.quickActions.words.mention'); } },
  { id: 'channel', get label() { return t('ui.quickActions.referenceAChannel'); }, get words() { return t('ui.quickActions.words.channel'); } },
  { id: 'thread', get label() { return t('ui.quickActions.referenceAThread'); }, get words() { return t('ui.quickActions.words.thread'); } },
  { id: 'image', get label() { return t('ui.quickActions.image'); }, get words() { return t('ui.quickActions.words.image'); } },
  { id: 'quote', get label() { return t('ui.quickActions.quote'); }, get words() { return t('ui.quickActions.words.quote'); } },
  { id: 'code', get label() { return t('ui.quickActions.code'); }, get words() { return t('ui.quickActions.words.code'); } },
  { id: 'poll', get label() { return t('ui.quickActions.poll'); }, get words() { return t('ui.quickActions.words.poll'); } },
];

// Poll is offered only where a poll can be added (a new post, not an edit).
export function filterQuickActions(query: string, opts: { poll?: boolean } = {}) {
  const q = query.trim().toLowerCase();
  const offered = opts.poll ? QUICK_ACTIONS : QUICK_ACTIONS.filter((a) => a.id !== 'poll');
  if (!q) return offered;
  return offered.filter((a) => a.label.toLowerCase().includes(q) || a.words.split(' ').some((w) => w.startsWith(q)));
}

export type Suggestion =
  | { key: string; kind: 'user' | 'group'; id: Id; name: string; hint?: string; badge?: 'ai' | 'app' | null }
  | { key: string; kind: 'action'; action: QuickActionId; name: string }
  | { key: string; kind: 'channel'; channel: Channel }
  | { key: string; kind: 'thread'; id: Id; channelId: Id; title: string; by?: string; followers?: number };

export function SuggestionList({ items, index, label, heading, onPick, onHover, loading }: {
  items: Suggestion[];
  index: number;
  label: string;
  heading: string;
  onPick: (s: Suggestion) => void;
  onHover: (i: number) => void;
  loading?: boolean;
}) {
  let lastGroup = '';
  return (
    <ul className="mention-list" id="mention-list" role="listbox" aria-label={label}>
      <li className="suggest-head" role="presentation">{heading}</li>
      {items.map((s, i) => {
        const group = s.kind === 'channel' ? t('ui.quickActions.channels') : s.kind === 'thread' ? t('ui.quickActions.threads') : '';
        const showGroup = group && group !== lastGroup && items.some((x) => x.kind !== s.kind);
        if (group) lastGroup = group;
        return (
          <li key={s.key} role="option" aria-selected={i === index} aria-label={ariaFor(s)}>
            {showGroup && <div className="suggest-group" role="presentation">{group}</div>}
            <button type="button" className={s.kind === 'action' ? 'mention-option is-action' : 'mention-option'} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(s)} onMouseEnter={() => onHover(i)}>
              {row(s)}
            </button>
          </li>
        );
      })}
      {loading && <li className="suggest-note" role="presentation">{t('ui.quickActions.searching')}</li>}
    </ul>
  );
}

function ariaFor(s: Suggestion): string {
  if (s.kind === 'user' || s.kind === 'group') return t('ui.quickActions.userName', { name: s.badge ? `${s.name}, ${badgeText(s.badge)}` : s.name });
  if (s.kind === 'channel') return t('ui.quickActions.channelName', { name: s.channel.name });
  if (s.kind === 'thread') return t('ui.quickActions.threadName', { title: s.title });
  return s.name;
}

function row(s: Suggestion) {
  if (s.kind === 'user') return <><Avatar user={{ id: s.id, name: s.name }} size="s" /><span className="mention-name">{s.name}</span><AuthorBadge kind={s.badge ?? null} />{s.hint && <span className="mention-hint">{s.hint}</span>}</>;
  if (s.kind === 'group') return <><span className="group-badge" aria-hidden="true"><Icon name="at" /></span><span className="mention-name">{s.name}</span>{s.hint && <span className="mention-hint">{s.hint}</span>}</>;
  if (s.kind === 'channel') {
    const n = s.channel.memberIds?.length;
    return <><span className="ref-icon"><ChannelIcon channel={s.channel} /></span><span className="mention-name">{s.channel.name}</span>{n !== undefined && <span className="mention-hint">{t('ui.quickActions.members', { count: n })}</span>}</>;
  }
  if (s.kind === 'thread') {
    const sub = [s.by ? t('ui.quickActions.threadBy', { by: s.by }) : '', s.followers !== undefined ? t('ui.quickActions.followers', { count: s.followers }) : ''].filter(Boolean).join(' · ');
    return <><span className="ref-icon"><Icon name="message" /></span><span className="ref-text"><span className="mention-name">{s.title}</span>{sub && <span className="ref-sub">{sub}</span>}</span></>;
  }
  if (s.kind !== 'action') return null;
  // Twist: an icon, the action and the character that starts it
  const look = ACTION_LOOK[s.action];
  return <><span className="ref-icon"><Icon name={look.icon} /></span><span className="mention-name">{s.name}</span>{look.key && <kbd className="action-key">{look.key}</kbd>}</>;
}

const ACTION_LOOK: Record<QuickActionId, { icon: 'at' | 'hash' | 'threadStack' | 'image' | 'quote' | 'codeFrame' | 'poll'; key?: string }> = {
  mention: { icon: 'at', key: '@' },
  channel: { icon: 'hash', key: '#' },
  thread: { icon: 'threadStack', key: '+' },
  image: { icon: 'image' },
  quote: { icon: 'quote', key: '>' },
  code: { icon: 'codeFrame', key: '```' },
  poll: { icon: 'poll' },
};
