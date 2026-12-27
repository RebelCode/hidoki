import { t as tr, type MessageKey } from '../i18n/index.ts';
export type HotkeyId =
  | 'open' | 'back' | 'overview' | 'palette' | 'butler' | 'nextThread' | 'previousThread' | 'nextComment' | 'previousComment' | 'nextSidebar' | 'previousSidebar' | 'undo' | 'toggleSidebar'
  | 'search' | 'inbox' | 'inboxDone' | 'saved' | 'alerts' | 'followUps' | 'messages' | 'channelBrowser' | 'settings' | 'inboxMentions'
  | 'done' | 'notDone' | 'doneNext'
  | 'compose' | 'replyReopen' | 'toggleSave' | 'remindMe' | 'toggleRead' | 'toggleMute' | 'close' | 'move' | 'togglePin' | 'threadDetails'
  | 'dmReply' | 'dmToggleRead' | 'dmToggleMute'
  | 'commentUnread' | 'commentReact' | 'commentEdit' | 'commentDelete' | 'commentCopyText' | 'commentQuote' | 'commentFollowUp'
  | 'previewPrevious' | 'previewNext'
  | 'quickActions' | 'referenceChannel' | 'referenceThread' | 'mentionPeople' | 'copyMarkdown' | 'pastePlainText' | 'addNewLine' | 'postSend' | 'sendLater'
  | 'bold' | 'italic' | 'link' | 'strikethrough' | 'heading' | 'inlineCode' | 'codeBlock' | 'quote' | 'numberedList' | 'bulletedList' | 'undoFormat';

export interface HotkeyDef {
  id: HotkeyId;
  label: string;
  /** Bindings on a Mac. "Mod" is Cmd there. */
  keys: string[];
  /** Bindings on Windows and Linux when they differ from the Mac ones. "Mod" is Ctrl there. */
  other?: string[];
  /** Handled by the editor or viewer itself; listed in the overview but not bound by the global handler. */
  local?: boolean;
}

export interface HotkeyGroup {
  id: string;
  title: string;
  items: HotkeyDef[];
}

export const sequenceSeparator = (): string => tr('lib.hotkeys.then');

const d = (id: HotkeyId, label: MessageKey, keys: string[], opts: { other?: string[]; local?: boolean } = {}): HotkeyDef => ({ id, get label() { return tr(label); }, keys, other: opts.other, local: !!opts.local });
const local = { local: true };

export const keysOf = (def: HotkeyDef, mac: boolean = isMac()): string[] => (mac ? def.keys : def.other ?? def.keys);

export const HOTKEY_GROUPS: HotkeyGroup[] = [
  {
    id: 'general',
    get title() { return tr('lib.hotkeys.general'); },
    items: [
      d('open', 'lib.hotkeys.action.open', ['Enter']),
      d('back', 'lib.hotkeys.action.back', ['Escape']),
      d('overview', 'lib.hotkeys.action.overview', ['?']),
      d('palette', 'lib.hotkeys.action.palette', ['Mod+K']),
      d('butler', 'lib.hotkeys.action.butler', ['Mod+J']),
      d('nextThread', 'lib.hotkeys.action.nextThread', ['j']),
      d('previousThread', 'lib.hotkeys.action.previousThread', ['k']),
      d('nextComment', 'lib.hotkeys.action.nextComment', ['n']),
      d('previousComment', 'lib.hotkeys.action.previousComment', ['p']),
      d('nextSidebar', 'lib.hotkeys.action.nextSidebar', ['Alt+ArrowDown']),
      d('previousSidebar', 'lib.hotkeys.action.previousSidebar', ['Alt+ArrowUp']),
      d('undo', 'lib.hotkeys.action.undo', ['z']),
      d('toggleSidebar', 'lib.hotkeys.action.toggleSidebar', ['Mod+\\']),
    ],
  },
  {
    id: 'navigation',
    get title() { return tr('lib.hotkeys.navigation'); },
    items: [
      d('search', 'lib.hotkeys.action.search', ['/']),
      d('inbox', 'lib.hotkeys.action.inbox', ['g i']),
      d('inboxDone', 'lib.hotkeys.action.inboxDone', ['g e']),
      d('inboxMentions', 'lib.hotkeys.action.inboxMentions', ['g d']),
      d('saved', 'lib.hotkeys.action.saved', ['g s']),
      d('followUps', 'lib.hotkeys.action.followUps', ['g f']),
      d('alerts', 'lib.hotkeys.action.alerts', ['g a']),
      d('messages', 'lib.hotkeys.action.messages', ['g m']),
      d('channelBrowser', 'lib.hotkeys.action.channelBrowser', ['g c']),
      d('settings', 'lib.hotkeys.action.settings', ['o s']),
    ],
  },
  {
    id: 'inbox',
    get title() { return tr('lib.hotkeys.inbox'); },
    items: [
      d('done', 'lib.hotkeys.action.done', ['e']),
      d('doneNext', 'lib.hotkeys.action.doneNext', ['Mod+Shift+E']),
      d('notDone', 'lib.hotkeys.action.notDone', ['Shift+E']),
    ],
  },
  {
    id: 'threads',
    get title() { return tr('lib.hotkeys.threads'); },
    items: [
      d('compose', 'lib.hotkeys.action.compose', ['c']),
      d('replyReopen', 'lib.hotkeys.action.replyReopen', ['r']),
      d('toggleSave', 'lib.hotkeys.action.toggleSave', ['s']),
      d('remindMe', 'lib.hotkeys.action.remindMe', ['Shift+S']),
      d('toggleRead', 'lib.hotkeys.action.toggleRead', ['u']),
      d('toggleMute', 'lib.hotkeys.action.toggleMute', ['Shift+M']),
      d('close', 'lib.hotkeys.action.close', ['#']),
      d('move', 'lib.hotkeys.action.move', ['v']),
      d('togglePin', 'lib.hotkeys.action.togglePin', ['Shift+P']),
      d('threadDetails', 'lib.hotkeys.action.threadDetails', ['i']),
    ],
  },
  {
    id: 'conversations',
    get title() { return tr('lib.hotkeys.dms'); },
    items: [
      d('dmReply', 'lib.hotkeys.action.dmReply', ['r']),
      d('dmToggleRead', 'lib.hotkeys.action.dmToggleRead', ['u']),
      d('dmToggleMute', 'lib.hotkeys.action.dmToggleMute', ['Shift+M']),
    ],
  },
  {
    id: 'comments',
    get title() { return tr('lib.hotkeys.commentsMessages'); },
    items: [
      d('commentUnread', 'lib.hotkeys.action.commentUnread', ['Shift+U']),
      d('commentReact', 'lib.hotkeys.action.commentReact', ['+']),
      d('commentEdit', 'lib.hotkeys.action.commentEdit', ['Mod+E'], { other: ['F2'] }),
      d('commentDelete', 'lib.hotkeys.action.commentDelete', ['Mod+Backspace'], { other: ['Shift+Delete'] }),
      d('commentCopyText', 'lib.hotkeys.action.commentCopyText', ['Mod+C']),
      d('commentQuote', 'lib.hotkeys.action.commentQuote', ['q']),
      d('commentFollowUp', 'lib.hotkeys.action.commentFollowUp', ['Shift+F']),
    ],
  },
  {
    id: 'preview',
    get title() { return tr('lib.hotkeys.attachmentsPreview'); },
    items: [d('previewPrevious', 'lib.hotkeys.action.previewPrevious', ['ArrowLeft'], local), d('previewNext', 'lib.hotkeys.action.previewNext', ['ArrowRight'], local)],
  },
  {
    id: 'compose',
    get title() { return tr('lib.hotkeys.compose'); },
    items: [
      d('quickActions', 'lib.hotkeys.action.quickActions', ['/'], local),
      d('referenceChannel', 'lib.hotkeys.action.referenceChannel', ['#'], local),
      d('referenceThread', 'lib.hotkeys.action.referenceThread', ['/'], local),
      d('mentionPeople', 'lib.hotkeys.action.mentionPeople', ['@'], local),
      d('copyMarkdown', 'lib.hotkeys.action.copyMarkdown', ['Mod+Shift+C']),
      d('pastePlainText', 'lib.hotkeys.action.pastePlainText', ['Mod+Shift+V'], local),
      d('addNewLine', 'lib.hotkeys.action.addNewLine', ['Shift+Enter'], local),
      d('postSend', 'lib.hotkeys.action.postSend', ['Mod+Enter'], local),
      d('sendLater', 'lib.hotkeys.action.sendLater', ['Mod+Shift+Enter'], local),
    ],
  },
  {
    id: 'format',
    get title() { return tr('lib.hotkeys.format'); },
    items: [
      d('bold', 'lib.hotkeys.action.bold', ['Mod+B'], local),
      d('italic', 'lib.hotkeys.action.italic', ['Mod+I'], local),
      d('link', 'lib.hotkeys.action.link', ['Mod+K'], local),
      d('strikethrough', 'lib.hotkeys.action.strikethrough', ['Mod+Shift+X'], local),
      d('heading', 'lib.hotkeys.action.heading', ['Mod+Shift+1', 'Mod+Shift+2'], local),
      d('inlineCode', 'lib.hotkeys.action.inlineCode', ['Mod+E'], local),
      d('codeBlock', 'lib.hotkeys.action.codeBlock', ['Mod+Shift+E'], local),
      d('quote', 'lib.hotkeys.action.quote', ['Mod+Shift+9'], local),
      d('numberedList', 'lib.hotkeys.action.numberedList', ['Mod+Shift+7'], local),
      d('bulletedList', 'lib.hotkeys.action.bulletedList', ['Mod+Shift+8'], local),
      d('undoFormat', 'lib.hotkeys.action.undoFormat', ['Mod+Z'], local),
    ],
  },
];

export const ALL_HOTKEYS: HotkeyDef[] = HOTKEY_GROUPS.flatMap((g) => g.items);

export interface KeyLike {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

interface Parsed {
  key: string;
  shift: boolean;
  mod: boolean;
  alt: boolean;
}

export function parseChord(chord: string): Parsed {
  const out: Parsed = { key: '', shift: false, mod: false, alt: false };
  let rest = chord;
  for (;;) {
    const m = /^(Mod|Shift|Alt)\+(?=.)/.exec(rest);
    if (!m) break;
    if (m[1] === 'Mod') out.mod = true;
    else if (m[1] === 'Shift') out.shift = true;
    else out.alt = true;
    rest = rest.slice(m[0].length);
  }
  out.key = rest;
  return out;
}

const isLetter = (k: string) => k.length === 1 && k.toLowerCase() !== k.toUpperCase();

export function chordMatches(e: KeyLike, chord: string, mac?: boolean): boolean {
  const p = parseChord(chord);
  const mod = mac === undefined ? e.metaKey || e.ctrlKey : mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (p.mod !== mod || p.alt !== e.altKey) return false;
  if (e.metaKey && e.ctrlKey) return false;
  if (isLetter(p.key)) return e.key.toLowerCase() === p.key.toLowerCase() && p.shift === e.shiftKey;
  if (p.key.length === 1 && !p.shift) return e.key === p.key;
  if (p.key.length === 1) return e.key === p.key;
  return e.key === p.key && p.shift === e.shiftKey;
}

export const isModifierKey = (key: string) => key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'CapsLock' || key === 'Dead';

// A person's own shortcut, by its id on the server.
export type CustomBindingId = `custom:${number}`;
export type BindingId = HotkeyId | CustomBindingId;

export interface Binding {
  id: BindingId;
  seq: string[];
}

export function bindingsFor(defs: HotkeyDef[] = ALL_HOTKEYS, mac: boolean = isMac()): Binding[] {
  const out: Binding[] = [];
  for (const def of defs) {
    if (def.local) continue;
    for (const k of keysOf(def, mac)) out.push({ id: def.id, seq: k.split(' ') });
  }
  return out;
}

export interface Matcher {
  feed(e: KeyLike, accept?: (id: BindingId) => boolean): { id: BindingId | null; pending: boolean };
  reset(): void;
}

export const SEQUENCE_TIMEOUT_MS = 1500;

export function createMatcher(bindings: Binding[] = bindingsFor(), now: () => number = () => Date.now(), mac?: boolean): Matcher {
  let buffer: KeyLike[] = [];
  let last = 0;
  const snap = (e: KeyLike): KeyLike => ({ key: e.key, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey });
  const fits = (seq: string[], keys: KeyLike[]) => keys.length <= seq.length && keys.every((k, i) => chordMatches(k, seq[i], mac));
  const step = (keys: KeyLike[], accept: (id: BindingId) => boolean) => {
    const live = bindings.filter((b) => fits(b.seq, keys));
    const done = live.find((b) => b.seq.length === keys.length && accept(b.id));
    const longer = live.some((b) => b.seq.length > keys.length);
    return { done, longer };
  };
  return {
    reset() {
      buffer = [];
    },
    feed(e, accept = () => true) {
      const t = now();
      if (t - last > SEQUENCE_TIMEOUT_MS) buffer = [];
      last = t;
      let keys = [...buffer, snap(e)];
      let r = step(keys, accept);
      if (!r.done && !r.longer && buffer.length) {
        keys = [snap(e)];
        r = step(keys, accept);
      }
      if (r.done) {
        buffer = [];
        return { id: r.done.id, pending: false };
      }
      if (r.longer) {
        buffer = keys;
        return { id: null, pending: true };
      }
      buffer = [];
      return { id: null, pending: false };
    },
  };
}

export const isMac = (): boolean => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

const KEY_NAMES: Record<string, string> = { get Escape() { return tr('lib.hotkeys.esc'); }, get Delete() { return tr('lib.hotkeys.delete'); }, get Backspace() { return tr('lib.hotkeys.backspace'); }, get Enter() { return tr('lib.hotkeys.enter'); }, ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };

export function chordLabels(chord: string, mac = isMac()): string[] {
  const p = parseChord(chord);
  const out: string[] = [];
  if (p.mod) out.push(mac ? '⌘' : tr('lib.hotkeys.ctrl'));
  if (p.alt) out.push(mac ? '⌥' : tr('lib.hotkeys.alt'));
  if (p.shift) out.push(mac ? '⇧' : tr('lib.hotkeys.shift'));
  out.push((mac && p.key === 'Backspace' ? '⌫' : undefined) ?? KEY_NAMES[p.key] ?? (p.key.length === 1 ? p.key.toUpperCase() : p.key));
  return out;
}

// A built-in hotkey's keys as separate caps, the way Twist's menus show them ("⇧ M").
export function hotkeyCaps(id: HotkeyId, mac = isMac()): string | undefined {
  const def = ALL_HOTKEYS.find((d) => d.id === id);
  if (!def) return undefined;
  return keysOf(def, mac)[0].split(' ').map((c) => chordLabels(c, mac).join(' ')).join(' ' + sequenceSeparator() + ' ');
}

export function keyLabel(keys: string, mac = isMac()): string {
  return keys.split(' ').map((c) => chordLabels(c, mac).join(mac ? '' : '+')).join(' ' + sequenceSeparator() + ' ');
}

type Listener = () => void;
const overviewListeners = new Set<Listener>();
export function onOverviewRequest(fn: Listener): () => void {
  overviewListeners.add(fn);
  return () => void overviewListeners.delete(fn);
}
export function requestOverview(): void {
  overviewListeners.forEach((fn) => fn());
}
