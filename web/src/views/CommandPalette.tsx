import { useEffect, useMemo, useRef, useState } from 'react';
import { useBackClose } from '../lib/backStack.ts';
import { useLocation, useNavigate } from 'react-router';
import type { Id } from '../api/types.ts';
import { ALL_HOTKEYS, isMac, keyLabel, keysOf, type HotkeyId } from '../lib/hotkeys.ts';
import { symbolIcon } from '../lib/channelSymbols.ts';
import { rank } from '../lib/palette.ts';
import { snoozeUntilFor } from '../lib/snooze.ts';
import { butlerOn } from '../lib/ai.ts';
import { requestTour } from '../lib/tour.ts';
import { useShortcuts } from '../lib/shortcuts.ts';
import { setTheme, useThemeChoice } from '../lib/theme.ts';
import { clearSnooze, errorMessage, markAllConversationsRead, markAllDone, markAllRead, setSnooze, startConversation, toast } from '../store/actions.ts';
import { getState, useStore } from '../store/store.ts';
import { canSuggest, suggestFollowUps } from '../store/followUpSuggestions.ts';
import { Icon } from '../ui/Icon.tsx';
import { lazyView } from '../lib/lazy.ts';

const ButlerPanel = lazyView(() => import('./ButlerPanel.tsx').then((m) => ({ default: m.ButlerPanel })));
import { conversationTitle } from './ConversationDialogs.tsx';
import { applicable, hotkeyContext, PALETTE_EVENT, placePath, runHotkey, runRoutine } from './useHotkeys.ts';
import { settingsState } from './settings/open.ts';
import { t as tr } from '../i18n/index.ts';
import { t } from '../i18n/index.ts';

type Kind = 'Command' | 'Shortcut' | 'Channel' | 'Thread' | 'Person' | 'Conversation' | 'Search' | 'Butler';
const KIND_LABEL: Record<Kind, () => string> = {
  Command: () => tr('commandPalette.kind.command'),
  Shortcut: () => tr('commandPalette.kind.shortcut'),
  Channel: () => tr('commandPalette.kind.channel'),
  Thread: () => tr('commandPalette.kind.thread'),
  Person: () => tr('commandPalette.kind.person'),
  Conversation: () => tr('commandPalette.kind.conversation'),
  Search: () => tr('commandPalette.kind.search'),
  Butler: () => tr('commandPalette.kind.butler'),
};
type Item = { key: string; kind: Kind; label: string; hint?: string; keys?: string; keywords?: string; weight?: number; icon: string; run: () => void };

// Hotkeys the palette doesn't offer: moving through lists and posts only makes sense from the keyboard.
const KEY_ONLY = new Set<HotkeyId>(['open', 'back', 'nextThread', 'previousThread', 'nextComment', 'previousComment', 'nextSidebar', 'previousSidebar', 'palette', 'butler', 'undo']);
const nowSec = () => Math.floor(Date.now() / 1000);

function useItems(ws: Id, query: string): Item[] {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const channels = useStore((s) => s.channels);
  const threads = useStore((s) => s.threads);
  const users = useStore((s) => s.users);
  const conversations = useStore((s) => s.conversations);
  const meId = useStore((s) => s.me?.id);
  const snoozed = useStore((s) => !!s.me?.snoozeUntil && s.me.snoozeUntil > nowSec());
  const butler = useStore(butlerOn);
  const theme = useThemeChoice();
  const { items: custom } = useShortcuts();
  const mac = isMac();

  const all = useMemo(() => {
    const go = (to: string) => () => void navigate(to);
    const openSettings = (to: string) => () => void navigate(to, { state: settingsState() });
    const ctx = hotkeyContext(pathname);
    const out: Item[] = [];
    for (const def of ALL_HOTKEYS) {
      if (def.local || KEY_ONLY.has(def.id) || !applicable(def.id, ctx)) continue;
      out.push({ key: 'hk:' + def.id, kind: 'Command', label: def.label, keys: keysOf(def, mac).map((k) => keyLabel(k, mac)).join(', '), icon: 'chevron', weight: 3, run: () => runHotkey(def.id) });
    }
    const extra: [string, string, () => void, string?][] = [
      [tr('commandPalette.markAllInboxThreads'), tr('commandPalette.keywords.everything'), () => void markAllRead()],
      [tr('commandPalette.markAllInboxThreads2'), tr('commandPalette.keywords.clearInbox'), () => void markAllDone()],
      [tr('commandPalette.markAllMessagesRead'), tr('commandPalette.keywords.conversations'), () => void markAllConversationsRead()],
      ...(snoozed
        ? [[tr('commandPalette.turnOffSnooze'), tr('commandPalette.keywords.notifications'), () => void clearSnooze()] as [string, string, () => void]]
        : ([1, 4, 24] as const).map((h): [string, string, () => void] => [t('commandPalette.snoozeFor', { count: h }), tr('commandPalette.keywords.pause'), () => void setSnooze(snoozeUntilFor(h, nowSec()))])),
      ...([['system', tr('commandPalette.appearanceSystem')], ['light', tr('commandPalette.appearanceLight')], ['dark', tr('commandPalette.appearanceDark')]] as const).map(
        ([choice, label]): [string, string, () => void, string?] => [label, tr('commandPalette.keywords.theme'), () => setTheme(choice), choice === theme ? 'check' : undefined],
      ),
      [tr('commandPalette.editKeyboardShortcuts'), tr('commandPalette.keywords.bindings'), openSettings('/settings/shortcuts')],
      [tr('commandPalette.yourAccountSettings'), tr('commandPalette.keywords.profile'), openSettings('/settings')],
      [tr('commandPalette.setAnAwayStatus'), tr('commandPalette.keywords.vacation'), openSettings('/settings/dnd')],
      [tr('commandPalette.takeTheTour'), tr('commandPalette.keywords.tour'), requestTour],
    ];
    // With a thread open: ask the AI for follow-ups in it, where the person may.
    const openThread = /\/t\/(\d+)(?:[/?#]|$)/.exec(pathname);
    const shown = openThread ? threads[Number(openThread[1])] : undefined;
    if (shown && canSuggest(getState(), { channelId: shown.channelId })) {
      extra.push([tr('followUps.suggest.palette'), tr('followUps.suggest.menu'), () => void suggestFollowUps({ threadId: shown.id })]);
    }
    for (const [label, keywords, run, icon = 'chevron'] of extra) out.push({ key: 'x:' + label, kind: 'Command', label, keywords, icon, weight: 2, run });
    for (const s of custom) {
      const target = s.kind === 'place' ? placePath(ws, s.target) : null;
      out.push({
        key: 'sc:' + s.id, kind: 'Shortcut', label: s.label || s.keys, keys: keyLabel(s.keys, mac), icon: 'star', weight: 4,
        run: () => (s.kind === 'routine' ? void runRoutine(s) : s.kind === 'place' ? void navigate(target!) : runHotkey(s.target.action as HotkeyId)),
      });
    }
    for (const c of Object.values(channels)) {
      if (c.workspaceId !== ws || c.archived) continue;
      out.push({ key: 'ch:' + c.id, kind: 'Channel', label: c.name, hint: c.isMember ? undefined : tr('commandPalette.notJoined'), keywords: '#' + c.name, icon: symbolIcon(c.symbol) ?? (c.public ? 'hash' : 'lock'), weight: c.isMember ? 1 : 0, run: go(`/w/${ws}/ch/${c.id}`) });
    }
    const recent = Object.values(threads).filter((t) => t.workspaceId === ws).sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt).slice(0, 400);
    for (const t of recent) {
      out.push({ key: 't:' + t.id, kind: 'Thread', label: t.title, hint: channels[t.channelId]?.name, icon: 'message', run: go(`/w/${ws}/ch/${t.channelId}/t/${t.id}`) });
    }
    for (const u of Object.values(users)) {
      if (u.id === meId || u.removed) continue;
      out.push({
        key: 'u:' + u.id, kind: 'Person', label: u.name, keywords: u.shortName, hint: tr('commandPalette.message'), icon: 'users',
        run: () => {
          startConversation([u.id]).then((c) => navigate(`/w/${ws}/msg/${c.id}`), (e) => toast({ tone: 'error', message: errorMessage(e) }));
        },
      });
    }
    for (const c of Object.values(conversations)) {
      if (c.workspaceId !== ws || c.userIds.length <= 2 || c.archived) continue;
      out.push({ key: 'cv:' + c.id, kind: 'Conversation', label: conversationTitle(c, users, meId), icon: 'message', run: go(`/w/${ws}/msg/${c.id}`) });
    }
    return out;
  }, [ws, pathname, channels, threads, users, conversations, meId, snoozed, theme, butler, custom, navigate, mac]);

  return useMemo(() => {
    const q = query.trim();
    // An empty query lists commands and your channels; anything else ranks every kind together.
    const found = q ? rank(all, q, 40) : rank(all.filter((i) => i.kind === 'Command' || i.kind === 'Shortcut' || (i.kind === 'Channel' && i.weight)), '', 60);
    if (!q) return found;
    const tail: Item[] = [{ key: 'search', kind: 'Search', label: tr('commandPalette.searchFor', { q }), icon: 'search', run: () => void navigate(`/w/${ws}/search?q=${encodeURIComponent(q)}`) }];
    if (butler) tail.unshift({ key: 'butler', kind: 'Butler', label: tr('commandPalette.askTheButler', { q }), icon: 'send', run: () => undefined });
    return [...found, ...tail];
  }, [all, query, butler, ws, navigate]);
}

export function CommandPalette({ ws }: { ws: Id }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'search' | 'butler'>('search');
  const [query, setQuery] = useState('');
  const [butlerFirst, setButlerFirst] = useState('');
  const [active, setActive] = useState(0);
  const [session, setSession] = useState(0);
  const butler = useStore(butlerOn);
  const close = () => setOpen(false);
  useBackClose(open, close);
  const items = useItems(ws, query);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const want = (e as CustomEvent<'search' | 'butler'>).detail === 'butler' && butlerOn(getState()) ? 'butler' : 'search';
      setMode(want);
      setQuery('');
      setButlerFirst('');
      setActive(0);
      setSession((n) => n + 1);
      setOpen(true);
    };
    window.addEventListener(PALETTE_EVENT, onOpen);
    return () => window.removeEventListener(PALETTE_EVENT, onOpen);
  }, []);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    document.getElementById('palette-opt-' + active)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    if (item.kind === 'Butler') {
      setButlerFirst(query);
      setMode('butler');
      return;
    }
    close();
    // After the dialog closes, so focus and route changes land on the page.
    requestAnimationFrame(item.run);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
      e.preventDefault();
      setActive((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if ((e.metaKey || e.ctrlKey) && butler && query.trim()) choose(items.find((i) => i.kind === 'Butler'));
      else choose(items[active]);
    }
  };

  return (
    <dialog
      ref={ref}
      className="dialog palette"
      aria-label={mode === 'butler' ? tr('commandPalette.butler') : tr('commandPalette.commandPalette')}
      onCancel={(e) => { e.preventDefault(); close(); }}
      onClick={(e) => { if (e.target === ref.current) close(); }}
      onClose={() => setOpen(false)}
    >
      {open && mode === 'search' && (
        <div className="palette-inner">
          <div className="palette-search">
            <Icon name="search" />
            <input
              autoFocus
              className="palette-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={tr('commandPalette.searchOrRunA')}
              aria-label={tr('commandPalette.searchCommandsAndPlaces')}
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={items.length ? 'palette-opt-' + active : undefined}
              aria-autocomplete="list"
              spellCheck={false}
            />
            {butler && (
              <button type="button" className="btn btn-s palette-butler-btn" onClick={() => { setButlerFirst(query); setMode('butler'); }} title={tr('commandPalette.askTheButler2', { keyLabel: keyLabel('Mod+J') })}>
                {tr('commandPalette.butler')}
              </button>
            )}
          </div>
          <ul id="palette-list" className="palette-list" role="listbox" aria-label={tr('commandPalette.results')}>
            {items.map((item, i) => (
              <li
                key={item.key}
                id={'palette-opt-' + i}
                role="option"
                aria-selected={i === active}
                className={'palette-item' + (i === active ? ' is-active' : '')}
                onMouseMove={() => i !== active && setActive(i)}
                onClick={() => choose(item)}
              >
                <Icon name={item.icon} />
                <span className="palette-label">{item.label}</span>
                {item.hint && <span className="palette-hint">{item.hint}</span>}
                {item.keys ? <kbd className="palette-keys">{item.keys}</kbd> : <span className="palette-kind">{KIND_LABEL[item.kind]()}</span>}
              </li>
            ))}
            {!items.length && <li className="palette-empty" role="presentation">{tr('commandPalette.nothingMatches')}</li>}
          </ul>
          <p className="palette-foot" aria-hidden="true">
            <span><kbd>↑</kbd><kbd>↓</kbd> {tr('commandPalette.toMove')}</span><span><kbd>{tr('commandPalette.enter')}</kbd> {tr('commandPalette.toOpen')}</span>
            {butler && <span><kbd>{keyLabel('Mod+Enter')}</kbd> {tr('commandPalette.toAskTheButler')}</span>}
            <span><kbd>{tr('commandPalette.esc')}</kbd> {tr('commandPalette.toClose')}</span>
          </p>
        </div>
      )}
      {open && mode === 'butler' && (
        <div className="palette-inner">
          <header className="palette-head">
            <button type="button" className="icon-btn" onClick={() => setMode('search')} aria-label={tr('commandPalette.backToCommands')}><Icon name="back" /></button>
            <h2>{tr('commandPalette.butler')}</h2>
            <button type="button" className="icon-btn" onClick={close} aria-label={tr('commandPalette.close')}><Icon name="close" /></button>
          </header>
          <ButlerPanel key={session} ws={ws} first={butlerFirst} onClose={close} />
        </div>
      )}
    </dialog>
  );
}
