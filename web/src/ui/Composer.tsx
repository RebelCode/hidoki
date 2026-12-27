import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { api, ApiError } from '../api/client.ts';
import type { Attachment, Id, PostInput, WorkspaceUser } from '../api/types.ts';
import { copyToClipboard } from '../lib/links.ts';
import { applyFormat, clipboardKeyFor, codeBlock, enterBreak, fromDisplay, inlineImages, isRemoteImage, markdownToCopy, insertImage, insertLink, linkAt, quoteBlock, removeInlineImage, removeLink, shortcutFor, syncDisplay, toDisplay, toggleLines, type FormatKey, type Sel } from '../lib/composerFormat.ts';
import { draftStorageKey, loadDraftExtras, loadPollDraft, saveDraftExtras, savePollDraft, type DraftExtras } from '../lib/drafts.ts';
import { pollInput, type PollDraft } from '../lib/polls.ts';
import { PollDialog } from './PollDialog.tsx';
import { imageSrc } from '../lib/files.ts';
import { extrasOf, mergeRestored, notifyDraftChange, onFocusRequest, onQuote, onReplace, onRestore, registerDraftProbe } from '../lib/composerBus.ts';
import { EMOJI, searchEmoji } from '../lib/emoji.ts';
import { channelRefLink, findMentionQuery, findTrigger, insertMention, rankCandidates, replaceTrigger, threadRefLink, type Candidate, type MentionQuery, type TriggerQuery } from '../lib/mentions.ts';
import { DEFAULT_NOTIFY, NOTIFY_TEXT, manyBody, manyTitle, notifyPayload, notifyWarning, type NotifyState, type NotifyWarning } from '../lib/notify.ts';
import { readOnlyMessage } from '../lib/billing.ts';
import { formatBytes } from '../lib/time.ts';
import { useReadOnly } from '../store/billing.ts';
import { useStore } from '../store/store.ts';
import { Avatar } from './Avatar.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { FormattingToolbar, Glyph, LinkDialog } from './FormattingToolbar.tsx';
import { Icon } from './Icon.tsx';
import { useOnline } from '../lib/online.ts';
import { butlerOn } from '../lib/ai.ts';
import { noConnection, offlineExplanation, type OfflineKind } from '../lib/offlineText.ts';
import { Markdown } from './Markdown.tsx';
import { NotifyPicker } from './NotifyPicker.tsx';
import { Popover } from './Popover.tsx';
import { agentCanSee, userBadge } from './AiBadge.tsx';
import { filterQuickActions, SuggestionList, type QuickActionId, type Suggestion } from './QuickActions.tsx';
import { t as tr } from '../i18n/index.ts';
import { isPhoneWidth, SendLaterMenu } from './SendLaterMenu.tsx';
import { useLongPress } from './useLongPress.ts';

export type { NotifyMode, NotifyState } from '../lib/notify.ts';

interface Upload {
  key: string;
  name: string;
  size: number;
  progress: number;
  inline?: boolean;
  attachment?: Attachment;
  error?: string;
  abort: AbortController;
}

export interface ComposerProps {
  draftKey: string;
  placeholder: string;
  expandedPlaceholder?: string;
  submitLabel?: string;
  enterToSends?: boolean;
  autoFocus?: boolean;
  // Disables Send while the surrounding form isn't ready (the new thread's title).
  blocked?: boolean;
  notify?: { defaultKind?: 'interacted' | 'channel'; defaultLabel: string; defaultCount?: number; defaultPeople?: Id[]; channelId?: Id; initial?: NotifyState; resetKey?: string | number };
  discard?: 'comment' | 'thread';
  onSubmit: (input: PostInput) => Promise<void>;
  onTyping?: () => void;
  header?: ReactNode;
  // Rendered under the notify row, above the text (the new thread's title, as in Twist).
  lead?: ReactNode;
  canSubmitEmpty?: boolean;
  onCancel?: () => void;
  onDiscarded?: () => void;
  initialContent?: string;
  compact?: boolean;
  pill?: boolean;
  offlineKind?: OfflineKind;
  // Send later: offered from the send button when given, and never while editing.
  onSchedule?: (input: PostInput, sendAt: number) => Promise<void>;
  // Who the post would notify, besides the sender, for the "<Name>'s morning" option.
  laterRecipients?: (input: PostInput) => WorkspaceUser[];
  // Polls: offered on new threads and comments ('thread', with the summary option) and messages.
  poll?: 'thread' | 'message';
  // Lets the form around it read what Send would post (the new thread's "Save as template…").
  payloadRef?: { current: (() => PostInput) | null };
}

const uploaded = (attachment: Attachment): Upload => ({ key: crypto.randomUUID(), name: attachment.fileName, size: attachment.size, progress: 1, abort: new AbortController(), attachment });

function loadDraft(key: string): string {
  try {
    return localStorage.getItem(draftStorageKey(key)) ?? '';
  } catch {
    return '';
  }
}

function saveDraft(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(draftStorageKey(key), value);
    else localStorage.removeItem(draftStorageKey(key));
  } catch {
    /* storage full or disabled: the draft stays in memory */
  }
  notifyDraftChange();
}

const threadInfo = new Map<Id, { by?: string; followers: number }>();

type Sug =
  | { kind: 'mention'; q: MentionQuery }
  | { kind: 'channel'; q: TriggerQuery }
  | { kind: 'slash'; q: TriggerQuery };

// Only a read-only workspace gets the wrapper, so everyone else keeps the plain form layout.
function ReadOnlySet({ on, children }: { on: boolean; children: ReactNode }) {
  return on ? <fieldset className="composer-set" disabled>{children}</fieldset> : <>{children}</>;
}

export function Composer(props: ComposerProps) {
  const readOnly = useReadOnly();
  const { draftKey, onSubmit, enterToSends = false, notify } = props;
  const editing = props.initialContent !== undefined;
  const wsId = useStore((s) => s.wsId);
  const usersMap = useStore((s) => s.users);
  const groups = useStore((s) => s.groups);
  const channels = useStore((s) => s.channels);
  const threads = useStore((s) => s.threads);
  const meId = useStore((s) => s.me?.id);
  const [text, setText] = useState(() => props.initialContent ?? loadDraft(draftKey));
  // A post may hold one poll. Not offered while editing or in a read-only workspace.
  const pollKind = editing || readOnly ? undefined : props.poll;
  const [poll, setPoll] = useState<PollDraft | null>(() => (pollKind ? loadPollDraft<PollDraft>(draftKey) : null));
  const [pollOpen, setPollOpen] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [expanded, setExpanded] = useState(false);
  const focusOnExpand = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sug, setSug] = useState<Sug | null>(null);
  const [refMode, setRefMode] = useState<'both' | 'channel' | 'thread'>('both');
  const [sIndex, setSIndex] = useState(0);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [emojiQuery, setEmojiQuery] = useState('');
  const [notifyState, setNotifyState] = useState<NotifyState>(notify?.initial ?? DEFAULT_NOTIFY);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [warn, setWarn] = useState<NotifyWarning>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const [full, setFull] = useState(false);
  // Height the reply box was dragged to with Twist's handle at the top right; null keeps it fitting its text.
  const [boxHeight, setBoxHeight] = useState<number | null>(null);
  const [fullHeight, setFullHeight] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const [link, setLink] = useState<{ label: string; url: string; existing: boolean; sel: Sel } | null>(null);
  const [found, setFound] = useState<{ id: Id; channelId: Id; title: string }[]>([]);
  const [searching, setSearching] = useState(false);
  // Polish: the server's model rewrites the draft in place; the text before it is kept for Undo.
  const canPolish = useStore(butlerOn);
  const [polishing, setPolishing] = useState(false);
  const [polished, setPolished] = useState<{ before: string; after: string } | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const caretRef = useRef(0);
  const dismissed = useRef<string | null>(null);
  const plainPaste = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const [laterOpen, setLaterOpen] = useState<null | 'menu' | 'sheet'>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const pendingAt = useRef<number | undefined>(undefined);

  // Files and tags that Undo of Send later put back.
  const restored = useRef<DraftExtras | null>(null);
  const keepRestored = (next: DraftExtras | null) => {
    restored.current = next;
    if (!editing) saveDraftExtras(draftKey, next);
  };

  useEffect(() => {
    if (editing) return;
    setText(loadDraft(draftKey));
    setPoll(props.poll ? loadPollDraft<PollDraft>(draftKey) : null);
    restored.current = loadDraftExtras(draftKey);
    setUploads((restored.current?.attachments ?? []).map(uploaded));
    if (restored.current?.notify && restored.current.channelId === notify?.channelId) setNotifyState(restored.current.notify);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, editing]);

  const changePoll = (next: PollDraft | null) => {
    setPoll(next);
    if (!editing) savePollDraft(draftKey, next);
    notifyDraftChange();
  };
  const pollRef = useRef(poll);
  pollRef.current = poll;

  const unsaved = useRef(false);
  useEffect(() => {
    if (editing) return;
    unsaved.current = true;
    const id = setTimeout(() => {
      unsaved.current = false;
      saveDraft(draftKey, text);
    }, 300);
    return () => clearTimeout(id);
  }, [text, draftKey, editing]);

  // Leaving within the debounce window must not lose the last keystrokes: the thread list reads this draft next.
  useEffect(() => {
    if (editing) return;
    return () => {
      if (!unsaved.current) return;
      unsaved.current = false;
      saveDraft(draftKey, textRef.current);
    };
  }, [draftKey, editing]);

  useEffect(() => {
    if (editing) return;
    return registerDraftProbe(draftKey, () => textRef.current.trim().length > 0 || !!pollRef.current || !!restored.current?.attachments.length);
  }, [draftKey, editing]);

  const resetKey = notify?.resetKey;
  useEffect(() => {
    const back = restored.current?.channelId === notify?.channelId ? restored.current?.notify : undefined;
    if (resetKey !== undefined) setNotifyState(back ?? notify?.initial ?? DEFAULT_NOTIFY);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const curSel = (): Sel => {
    const el = ta.current;
    return { text: el ? fromDisplay(el.value) : textRef.current, start: el?.selectionStart ?? caretRef.current, end: el?.selectionEnd ?? caretRef.current };
  };

  const commit = useCallback((next: Sel) => {
    const el = ta.current;
    if (!el) {
      setText(next.text);
      return;
    }
    el.focus();
    const old = el.value;
    const shown = toDisplay(next.text);
    let p = 0;
    while (p < old.length && p < shown.length && old[p] === shown[p]) p++;
    let s = 0;
    while (s < old.length - p && s < shown.length - p && old[old.length - 1 - s] === shown[shown.length - 1 - s]) s++;
    el.setSelectionRange(p, old.length - s);
    const mid = shown.slice(p, shown.length - s);
    let ok = false;
    try {
      ok = mid === '' ? document.execCommand('delete') : document.execCommand('insertText', false, mid);
    } catch {
      ok = false;
    }
    if (!ok || el.value !== shown) setText(next.text);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.start, next.end);
      caretRef.current = next.end;
      refreshSug(next.text, next.end);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshSug = (value: string, caret: number) => {
    caretRef.current = caret;
    const m = findMentionQuery(value, caret);
    const t = m ? null : findTrigger(value, caret);
    const id = m ? 'mention:' + m.start : t ? t.kind + ':' + t.start : null;
    if (!id) {
      dismissed.current = null;
      setSug(null);
      setRefMode('both');
      return;
    }
    if (id === dismissed.current) {
      setSug(null);
      return;
    }
    setSug(m ? { kind: 'mention', q: m } : t!.kind === 'channel' ? { kind: 'channel', q: t! } : { kind: 'slash', q: t! });
    setSIndex(0);
  };

  useEffect(() => {
    const off1 = onQuote(draftKey, (md) => {
      setExpanded(true);
      const cur = textRef.current;
      const block = quoteBlock(md);
      const base = cur && !cur.endsWith('\n\n') ? cur + (cur.endsWith('\n') ? '\n' : '\n\n') : cur;
      const next = base + block;
      setText(next);
      requestAnimationFrame(() => {
        const el = ta.current;
        el?.focus();
        el?.setSelectionRange(next.length, next.length);
      });
    });
    const off2 = onFocusRequest(draftKey, () => {
      focusOnExpand.current = true;
      setExpanded(true);
      ta.current?.focus();
    });
    // Undo of Send later puts the post back.
    const off3 = onRestore(draftKey, (back) => {
      setExpanded(true);
      const merged = mergeRestored(textRef.current, pollRef.current, back);
      setText(merged.text);
      changePoll(merged.poll);
      setUploads((u) => [...u, ...back.attachments.map(uploaded)]);
      setNotifyState(back.notify);
      keepRestored(extrasOf(restored.current?.attachments, back));
    });
    // A template replaces the text (the form asked first when there was any).
    const off4 = onReplace(draftKey, (next) => {
      setExpanded(true);
      setText(next);
      // Its own tags apply, not the ones that came back.
      if (restored.current) keepRestored({ ...restored.current, notify: undefined });
    });
    return () => {
      off1();
      off2();
      off3();
      off4();
    };
  }, [draftKey]);

  const notifyChannelId = useMemo(() => {
    if (!notify) return undefined;
    if (notify.channelId !== undefined) return notify.channelId;
    const m = /^t(\d+)$/.exec(draftKey);
    return m ? threads[Number(m[1])]?.channelId : undefined;
  }, [notify, draftKey, threads]);
  const notifyChannel = notifyChannelId !== undefined ? channels[notifyChannelId] : undefined;
  const isThreadDraft = draftKey === 'new-thread';

  const mentionItems = useMemo<Suggestion[]>(() => {
    if (sug?.kind !== 'mention') return [];
    // An agent that can't see this channel is left out: mentioning it there would reach nobody.
    const people: Candidate[] = Object.values(usersMap).filter((u) => !u.removed && u.id !== meId && agentCanSee(u, notifyChannel)).map((u) => ({ kind: 'user', id: u.id, name: u.name, hint: u.profession }));
    const gs: Candidate[] = groups.map((g) => ({ kind: 'group', id: g.id, name: g.name, hint: tr('ui.composer.peopleCount', { count: g.userIds.length }) }));
    return rankCandidates([...people, ...gs], sug.q.query).map((c) => ({ key: c.kind + c.id, kind: c.kind, id: c.id, name: c.name, hint: c.hint, badge: c.kind === 'user' ? userBadge(usersMap[c.id]) : null }));
  }, [sug, usersMap, groups, meId, notifyChannel]);

  const refQuery = sug?.kind === 'channel' ? sug.q.query.trim() : '';
  useEffect(() => {
    if (sug?.kind !== 'channel' || refMode === 'channel' || refQuery.length < 2 || !wsId) {
      setFound([]);
      setSearching(false);
      return;
    }
    let live = true;
    setSearching(true);
    const id = setTimeout(() => {
      api.search(wsId, { q: refQuery, limit: 12 })
        .then(async (rs) => {
          const hits = rs.filter((r) => r.kind === 'thread' && r.channelId !== undefined).slice(0, 6).map((r) => ({ id: r.id, channelId: r.channelId!, title: r.title }));
          await Promise.all(hits.filter((h) => !threadInfo.has(h.id)).map((h) => api.thread(h.id).then((t) => threadInfo.set(h.id, { by: usersMap[t.creator]?.name, followers: t.participants?.length ?? 0 })).catch(() => undefined)));
          if (live) setFound(hits);
        })
        .catch(() => live && setFound([]))
        .finally(() => live && setSearching(false));
    }, 200);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [sug?.kind, refQuery, refMode, wsId, usersMap]);

  const items = useMemo<Suggestion[]>(() => {
    if (!sug) return [];
    if (sug.kind === 'mention') return mentionItems;
    if (sug.kind === 'slash') return filterQuickActions(sug.q.query, { poll: !!pollKind }).map((a) => ({ key: a.id, kind: 'action', action: a.id, name: a.label }));
    const q = sug.q.query.trim().toLowerCase();
    const chs: Suggestion[] = refMode === 'thread' ? [] : Object.values(channels)
      .filter((c) => !c.archived && (c.isMember || c.public) && (!q || c.name.toLowerCase().includes(q)))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name))
      .slice(0, 6)
      .map((c) => ({ key: 'c' + c.id, kind: 'channel', channel: c }));
    const ths: Suggestion[] = refMode === 'channel' ? [] : found.map((t) => ({ key: 't' + t.id, kind: 'thread', id: t.id, channelId: t.channelId, title: t.title, by: threadInfo.get(t.id)?.by, followers: threadInfo.get(t.id)?.followers }));
    return [...chs, ...ths];
  }, [sug, mentionItems, channels, refMode, found]);

  const open = !!sug && (items.length > 0 || searching);

  const replaceAt = (q: MentionQuery, insert: string) => {
    const res = replaceTrigger(textRef.current, q, insert);
    commit({ text: res.text, start: res.caret, end: res.caret });
  };

  const pick = (s: Suggestion) => {
    if (!sug) return;
    const q = sug.q;
    if (s.kind === 'user' || s.kind === 'group') {
      const res = insertMention(textRef.current, q, { kind: s.kind, id: s.id, name: s.name });
      commit({ text: res.text, start: res.caret, end: res.caret });
      return;
    }
    if (s.kind === 'channel') return replaceAt(q, channelRefLink({ id: s.channel.id, workspaceId: s.channel.workspaceId, name: s.channel.name }) + ' ');
    if (s.kind === 'thread') return replaceAt(q, threadRefLink({ id: s.id, workspaceId: wsId ?? 0, channelId: s.channelId, title: s.title }) + ' ');
    if (s.kind === 'action') runAction(s.action, q);
  };

  const runAction = (a: QuickActionId, q?: MentionQuery) => {
    const cur = curSel();
    const t = q ? replaceTrigger(cur.text, q, '') : { text: cur.text, caret: cur.start };
    const base: Sel = { text: t.text, start: t.caret, end: q ? t.caret : cur.end };
    if (a === 'mention') return commit({ text: base.text.slice(0, base.start) + '@' + base.text.slice(base.end), start: base.start + 1, end: base.start + 1 });
    if (a === 'channel' || a === 'thread') {
      setRefMode(a);
      return commit({ text: base.text.slice(0, base.start) + '#' + base.text.slice(base.end), start: base.start + 1, end: base.start + 1 });
    }
    if (a === 'image') {
      commit(base);
      imageInput.current?.click();
      return;
    }
    if (a === 'quote') return commit(toggleLines(base, 'quote'));
    if (a === 'poll') {
      commit(base);
      setPollOpen(true);
      return;
    }
    commit(codeBlock(base));
  };

  const openQuick = () => {
    const cur = curSel();
    const lead = cur.start > 0 && !/\s/.test(cur.text[cur.start - 1]) ? ' ' : '';
    commit({ text: cur.text.slice(0, cur.start) + lead + '/' + cur.text.slice(cur.end), start: cur.start + lead.length + 1, end: cur.start + lead.length + 1 });
  };

  const insertAtCaret = (s: string) => {
    const cur = curSel();
    commit({ text: cur.text.slice(0, cur.start) + s + cur.text.slice(cur.end), start: cur.start + s.length, end: cur.start + s.length });
  };

  const openLink = () => {
    const sel = curSel();
    const l = linkAt(sel.text, sel.start, sel.end);
    setLink(l ? { label: l.label, url: l.url, existing: true, sel } : { label: sel.text.slice(sel.start, sel.end), url: '', existing: false, sel });
  };

  const doFormat = (k: FormatKey) => {
    if (k === 'link') return openLink();
    commit(applyFormat(curSel(), k));
  };

  const addFiles = useCallback((files: FileList | File[], inline = false) => {
    if (!wsId) return;
    for (const file of Array.from(files)) {
      const key = crypto.randomUUID();
      const abort = new AbortController();
      setUploads((u) => [...u, { key, name: file.name, size: file.size, progress: 0, abort, inline }]);
      api.upload(wsId, file, { signal: abort.signal, onProgress: (p) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))) })
        .then((attachment) => {
          if (inline) {
            const cur = curSel();
            commit(insertImage(cur, attachment.fileName || file.name, attachment.url));
            setUploads((u) => u.filter((x) => x.key !== key));
          } else {
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: 1, attachment } : x)));
          }
        })
        .catch((e: unknown) => {
          if (abort.signal.aborted) return;
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: e instanceof Error ? e.message : tr('ui.composer.failedToUpload') } : x)));
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsId]);

  const removeUpload = (key: string) => {
    const gone = uploads.find((x) => x.key === key)?.attachment;
    if (gone && restored.current) keepRestored({ ...restored.current, attachments: restored.current.attachments.filter((a) => a.url !== gone.url) });
    setUploads((u) => {
      u.find((x) => x.key === key)?.abort.abort();
      return u.filter((x) => x.key !== key);
    });
  };

  const uploading = uploads.some((u) => !u.attachment && !u.error);
  const ready = uploads.filter((u) => u.attachment).map((u) => u.attachment!);
  const images = useMemo(() => inlineImages(text), [text]);
  const online = useOnline();
  const canSend = !readOnly && !props.blocked && online && !sending && !uploading && (props.canSubmitEmpty || text.trim().length > 0 || ready.length > 0 || !!poll);

  const people = useMemo(() => Object.values(usersMap).filter((u) => u.id !== meId && !u.removed && !u.bot).sort((a, b) => a.name.localeCompare(b.name)), [usersMap, meId]);

  const payload = (): PostInput => {
    const input: PostInput = { content: text.trim(), attachments: ready };
    if (notify) Object.assign(input, notifyPayload(notifyState, meId));
    return input;
  };

  if (props.payloadRef) props.payloadRef.current = payload;

  // sendAt: Send later, through onSchedule. The composer clears the same way either way.
  const submit = async (confirmed = false, sendAt?: number) => {
    if (!canSend) return;
    if (notify && !confirmed) {
      const w = notifyWarning(notifyState, notifyChannel?.memberIds, meId);
      if (w) {
        pendingAt.current = sendAt;
        setWarn(w);
        return;
      }
    }
    setSending(true);
    setError(null);
    const input = payload();
    // A scheduled post's poll keeps its window from when it goes out.
    if (poll && pollKind) input.poll = pollInput(poll, { scheduled: sendAt !== undefined, dm: pollKind === 'message' });
    try {
      if (sendAt !== undefined && props.onSchedule) await props.onSchedule(input, sendAt);
      else await onSubmit(input);
      setText('');
      setUploads([]);
      if (poll) changePoll(null);
      keepRestored(null);
      setNotifyState(notify?.initial ?? DEFAULT_NOTIFY);
      setFull(false);
      setTab('write');
      if (props.pill) setExpanded(false);
      if (!editing) {
        unsaved.current = false;
        saveDraft(draftKey, '');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message.replace(/[.!?]?$/, '.') : tr('ui.composer.couldnTSend');
      setError(tr('ui.composer.yourTextIsStill', { msg }));
    } finally {
      setSending(false);
    }
  };

  const polish = async () => {
    const before = textRef.current;
    if (!wsId || !before.trim() || polishing) return;
    setPolishing(true);
    setError(null);
    try {
      const after = await api.polishDraft(wsId, before);
      // Typing while it ran wins: the answer is for text that's no longer there.
      if (textRef.current !== before) return;
      commit({ text: after, start: after.length, end: after.length });
      setPolished({ before, after });
    } catch (e) {
      setError(e instanceof ApiError && e.code === 'ai_off' ? tr('lib.ai.off') : e instanceof Error && e.message ? e.message : tr('ui.composer.polishFailed'));
    } finally {
      setPolishing(false);
    }
  };
  const undoPolish = () => {
    if (!polished) return;
    commit({ text: polished.before, start: polished.before.length, end: polished.before.length });
    setPolished(null);
  };

  const canLater = !!props.onSchedule && !editing && !readOnly;
  const openLater = () => {
    if (!canLater || !canSend) return;
    setLaterOpen(isPhoneWidth() ? 'sheet' : 'menu');
  };
  const holdToLater = useLongPress({ enabled: canLater, onLong: openLater });
  // Right-click opens it with a mouse. A held finger sends contextmenu too; the long-press already covers that.
  const onSendContextMenu = (e: ReactMouseEvent) => {
    holdToLater.onContextMenu?.(e);
    if (e.defaultPrevented) return;
    e.preventDefault();
    openLater();
  };
  const laterPeople = laterOpen && props.laterRecipients ? props.laterRecipients(payload()) : undefined;

  const dirty = editing ? text !== props.initialContent : text.trim().length > 0 || uploads.length > 0 || !!poll;
  const requestDiscard = () => {
    if (dirty) setDiscardOpen(true);
    else finishDiscard();
  };
  const finishDiscard = () => {
    uploads.forEach((u) => u.abort.abort());
    setUploads([]);
    setError(null);
    setFull(false);
    setTab('write');
    if (!editing) {
      setText('');
      if (poll) changePoll(null);
      keepRestored(null);
      unsaved.current = false;
      saveDraft(draftKey, '');
      setNotifyState(notify?.initial ?? DEFAULT_NOTIFY);
      setExpanded(false);
    }
    props.onDiscarded?.();
    props.onCancel?.();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && items.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSIndex((i) => (i + 1) % items.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSIndex((i) => (i - 1 + items.length) % items.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(items[Math.min(sIndex, items.length - 1)]); return; }
    }
    if (sug && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      dismissed.current = sug.kind + ':' + sug.q.start;
      setSug(null);
      return;
    }
    const ck = clipboardKeyFor(e);
    if (ck === 'copyMarkdown') { e.preventDefault(); void copyToClipboard(markdownToCopy(curSel()), tr('ui.composer.markdownCopied')); return; }
    if (ck === 'pastePlain') plainPaste.current = true;
    const fk = shortcutFor(e);
    if (fk) { e.preventDefault(); doFormat(fk); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey && canLater) { e.preventDefault(); openLater(); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); return; }
    if (e.key === 'Enter' && enterToSends && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); return; }
    // The key that makes a new line (Enter, or Shift+Enter where Enter sends) continues a list or starts a paragraph; Shift+Enter in a thread stays a plain line break.
    if (e.key === 'Enter' && e.shiftKey === enterToSends && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
      const next = enterBreak(curSel());
      if (next) { e.preventDefault(); commit(next); return; }
    }
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (full) setFull(false);
      else if (props.onCancel || props.pill || props.discard) requestDiscard();
      else ta.current?.blur();
    }
  };

  const onPaste = (e: ClipboardEvent) => {
    // Mod+Shift+V: the textarea inserts the text as is, and files on the clipboard are not attached.
    const plain = plainPaste.current;
    plainPaste.current = false;
    if (!plain && e.clipboardData.files.length) {
      e.preventDefault();
      addFiles(e.clipboardData.files);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  };

  const emojiList = useMemo(() => (emojiQuery ? searchEmoji(emojiQuery) : EMOJI), [emojiQuery]);
  const me = useStore((s) => (meId !== undefined ? s.users[meId] : undefined));
  const showFull = !props.pill || expanded || text.length > 0 || uploads.length > 0 || !!poll || pollOpen;
  useEffect(() => {
    if (showFull && focusOnExpand.current) {
      focusOnExpand.current = false;
      ta.current?.focus();
    }
  }, [showFull]);


  if (!showFull) {
    return (
      <div className="composer-collapsed">
        <Avatar user={me} size="l" />
        <button type="button" className="composer-pill" data-composer-pill onClick={() => { focusOnExpand.current = true; setExpanded(true); }}>
          {props.placeholder}
        </button>
      </div>
    );
  }

  const rich = !props.compact;
  const kind = props.discard ?? (isThreadDraft ? 'thread' : 'comment');
  const nobodyCopy = isThreadDraft ? { t: NOTIFY_TEXT.threadNobodyTitle, d: NOTIFY_TEXT.threadNobodyBody } : { t: NOTIFY_TEXT.commentNobodyTitle, d: NOTIFY_TEXT.commentNobodyBody };
  const placeholder = props.pill ? props.expandedPlaceholder ?? tr('ui.composer.typeForActions') : props.placeholder;
  const submitText = sending ? tr('ui.composer.posting') : uploading ? tr('ui.composer.uploadingShort') : props.pill ? tr('ui.composer.post') : props.submitLabel ?? tr('ui.composer.send');
  const draftShown = !editing && !focused && text.trim().length > 0 && !props.compact;

  return (
    <>
      <form
        className={'composer' + (dragging ? ' is-dragging' : '') + (readOnly ? ' is-readonly' : '') + (props.compact ? ' composer-compact' : '') + (full ? ' composer-full' : '') + ((full ? fullHeight : boxHeight) !== null ? ' composer-sized' : '')}
        style={(full ? fullHeight : boxHeight) !== null ? ({ '--composer-h': (full ? fullHeight : boxHeight) + 'px' } as CSSProperties) : undefined}
        onSubmit={(e) => { e.preventDefault(); void submit(); }}
        onDragOver={(e) => { if (e.dataTransfer.types.includes(tr('ui.composer.files'))) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
          setFocused(false);
          if (props.pill && !emojiOpen && !notifyOpen && !sending && !link && !discardOpen && !warn && !full && !laterOpen && !pollOpen) setExpanded(false);
        }}
        onDrop={onDrop}
      >
        {readOnly && <p className="composer-note" role="note">{readOnlyMessage()}</p>}
        <ReadOnlySet on={readOnly}>
        {props.header}
        {rich && (
          <div className="composer-head">
            {/* Twist: who gets notified sits at the top of the box; Write/Preview and the toolbar stay for full screen */}
              {notify && (
                <NotifyPicker
                  value={notifyState}
                  onChange={(next) => {
                    setNotifyState(next);
                    if (restored.current) keepRestored({ ...restored.current, notify: next });
                  }}
                  defaultKind={notify.defaultKind}
                  defaultLabel={notify.defaultLabel}
                  defaultPeople={notify.defaultPeople}
                  channelPeople={notifyChannel?.memberIds}
                  people={people}
                  groups={groups}
                  userById={(id) => usersMap[id]}
                  searchPlaceholder={NOTIFY_TEXT.commentSearch}
                  open={notifyOpen}
                  onOpenChange={setNotifyOpen}
                />
              )}
  
            {full && (
            <div className="composer-tabs" role="tablist" aria-label={tr('ui.composer.editorMode')}>
              <button type="button" role="tab" aria-selected={tab === 'write'} className={'composer-tab' + (tab === 'write' ? ' is-on' : '')} onClick={() => setTab('write')}>{tr('ui.composer.write')}</button>
              <button type="button" role="tab" aria-selected={tab === 'preview'} className={'composer-tab' + (tab === 'preview' ? ' is-on' : '')} onClick={() => setTab('preview')}>{tr('ui.composer.preview')}</button>
            </div>
            )}
            {draftShown && <span className="draft-label">{tr('ui.composer.draft')}</span>}
            {(props.pill || full) && <ResizeHandle textarea={ta} full={full} onResize={full ? setFullHeight : setBoxHeight} />}
            <button type="button" className="icon-btn composer-full-btn" onClick={() => setFull((f) => !f)} aria-label={full ? tr('ui.composer.exitFullScreen') : tr('ui.composer.expandComposer')} title={full ? tr('ui.composer.exitFullScreen') : tr('ui.composer.expandComposer')} aria-pressed={full}>
              <Glyph name={full ? 'exit' : 'full'} />
            </button>
          </div>
        )}
        {props.lead}
        {rich && full && tab === 'write' && <FormattingToolbar onFormat={doFormat} onImage={() => imageInput.current?.click()} onQuickActions={openQuick} />}
        <div className="composer-field">
          {tab === 'write' ? (
            <textarea
              ref={ta}
              data-composer
              value={toDisplay(text)}
              rows={props.compact ? 1 : 2}
              placeholder={placeholder}
              aria-label={placeholder}
              autoFocus={props.autoFocus}
              onChange={(e) => {
                const value = syncDisplay(e.target);
                setText(value);
                refreshSug(value, e.target.selectionStart);
                props.onTyping?.();
              }}
              onSelect={(e) => refreshSug(fromDisplay(e.currentTarget.value), e.currentTarget.selectionStart)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls={open ? 'mention-list' : undefined}
            />
          ) : (
            <div className="composer-preview">{text.trim() ? <Markdown content={text} /> : <p className="muted">{tr('ui.composer.nothingToPreview')}</p>}</div>
          )}
          {tab === 'write' && open && (
            <SuggestionList
              items={items}
              index={Math.min(sIndex, Math.max(items.length - 1, 0))}
              label={sug?.kind === 'slash' ? tr('ui.composer.quickActions') : sug?.kind === 'channel' ? tr('ui.composer.referenceAChannel') : tr('ui.composer.mentionSomeone')}
              heading={sug?.kind === 'slash' ? tr('ui.composer.actions') : sug?.kind === 'channel' ? (refMode === 'thread' ? tr('ui.composer.referenceAThread') : tr('ui.composer.referenceAChannel')) : tr('ui.composer.mentionSomeone')}
              onPick={pick}
              onHover={setSIndex}
              loading={searching}
            />
          )}
          {dragging && <div className="drop-hint">{tr('ui.composer.dropFilesToAttach')}</div>}
        </div>
        {images.length > 0 && (
          <ul className="inline-images" aria-label={tr('ui.composer.imagesInThisMessage')}>
            {images.map((im) => (
              <li key={`${im.from}:${im.url}`} className="inline-image">
                {isRemoteImage(im.url) ? <img src={imageSrc(im.url)} alt={im.alt} loading="lazy" referrerPolicy="no-referrer" /> : null}
                <button type="button" className="icon-btn icon-btn-s inline-image-delete" onClick={() => commit(removeInlineImage(curSel(), im))} aria-label={tr('ui.composer.deleteImage')} title={tr('ui.composer.deleteImage')}>
                  <Icon name="trash" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {uploads.length > 0 && (
          <ul className="uploads">
            {uploads.map((u) => {
              const busy = !u.attachment && !u.error;
              return (
                <li key={u.key} className={'upload' + (u.error ? ' upload-error' : '')}>
                  <Icon name={u.inline ? 'paperclip' : 'file'} />
                  <span className="upload-name">{u.name}</span>
                  <span className="upload-meta" role="status">
                    {u.error ? (u.inline ? tr('ui.composer.uploadFailed') : tr('ui.composer.failedToUpload')) : u.attachment ? tr('ui.composer.uploadComplete', { bytes: formatBytes(u.size) }) : tr('ui.composer.uploading', { round: Math.round(u.progress * 100) })}
                  </span>
                  {busy && <progress max={1} value={u.progress} aria-label={tr('ui.composer.uploading2', { name: u.name })} />}
                  <button type="button" className="icon-btn" onClick={() => removeUpload(u.key)} aria-label={busy ? tr('ui.composer.cancelUpload') : tr('ui.composer.removeAttachment')} title={busy ? tr('ui.composer.cancelUpload') : tr('ui.composer.removeAttachment')}>
                    <Icon name="close" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {poll && (
          <div className="poll-chip" role="group" aria-label={tr('polls.poll')}>
            <Icon name="poll" />
            <span className="poll-chip-text">{tr('polls.chip', { question: poll.question })}</span>
            <span aria-hidden="true">·</span>
            <button type="button" className="link-btn" onClick={() => setPollOpen(true)}>{tr('polls.edit')}</button>
            <span aria-hidden="true">·</span>
            <button type="button" className="link-btn" onClick={() => changePoll(null)}>{tr('polls.remove')}</button>
          </div>
        )}
        {error && <p className="composer-error" role="alert">{error}</p>}
        {polished && text === polished.after && (
          <p className="composer-note composer-polished" role="status">
            {tr('ui.composer.polished')} <button type="button" className="link-btn" onClick={undoPolish}>{tr('ui.composer.undoPolish')}</button>
          </p>
        )}
        <div className="composer-bar">
          <div className="composer-tools">
            {rich && (
              <button type="button" className="icon-btn" onClick={() => { openQuick(); ta.current?.focus(); }} aria-label={tr('ui.composer.quickActions')} title={tr('ui.composer.quickActions')}>
                <Icon name="bolt" />
              </button>
            )}
            <button type="button" className="icon-btn" onClick={() => fileInput.current?.click()} aria-label={tr('ui.composer.attachFile')} title={tr('ui.composer.attachFile')}>
              <Icon name="paperclip" />
            </button>
            {pollKind && (
              <button type="button" className="icon-btn composer-poll-btn" onClick={() => setPollOpen(true)} aria-label={tr('polls.poll')} title={tr('polls.poll')} aria-haspopup="dialog">
                <Icon name="poll" />
              </button>
            )}
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
            <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files, true); e.target.value = ''; }} />
            <div className="anchor">
              <button type="button" data-popover-trigger className="icon-btn" onClick={() => setEmojiOpen((o) => !o)} aria-label={tr('ui.composer.insertEmoji')} title={tr('ui.composer.insertEmoji')} aria-expanded={emojiOpen}>
                <Icon name="smile" />
              </button>
              <Popover open={emojiOpen} onClose={() => setEmojiOpen(false)} className="emoji-popover popover-up" label={tr('ui.composer.emoji')} floating>
                <input className="input" type="search" placeholder={tr('ui.composer.searchEmoji')} value={emojiQuery} onChange={(e) => setEmojiQuery(e.target.value)} autoFocus aria-label={tr('ui.composer.searchEmoji')} />
                <div className="emoji-grid">
                  {emojiList.map((em) => (
                    <button type="button" key={em.char} className="emoji-btn" title={em.names.split(' ')[0]} onClick={() => { insertAtCaret(em.char); setEmojiOpen(false); setEmojiQuery(''); }}>
                      {em.char}
                    </button>
                  ))}
                  {emojiList.length === 0 && <p className="muted small">{tr('ui.composer.noEmojiMatch', { emojiQuery })}</p>}
                </div>
              </Popover>
            </div>
            {rich && canPolish && (
              <button type="button" className="icon-btn" onClick={polish} disabled={polishing || !text.trim()} aria-busy={polishing}
                aria-label={polishing ? tr('ui.composer.polishing') : tr('ui.composer.polish')} title={polishing ? tr('ui.composer.polishing') : tr('ui.composer.polishTip')}>
                <Icon name="sparkle" />
              </button>
            )}
          </div>
          <div className="composer-actions">
            {props.onCancel && !props.pill && <button type="button" className="btn btn-ghost" onClick={requestDiscard}>{tr('ui.composer.cancel')}</button>}
            {(props.pill || props.discard) && !editing && <button type="button" className="btn btn-quiet" onClick={requestDiscard}>{tr('ui.composer.discard')}</button>}
            <div className={'send-split' + (canLater ? ' has-later' : '')} ref={splitRef}>
              <button type="submit" className={editing ? 'btn btn-primary' : 'btn btn-primary btn-sun'} disabled={!canSend} aria-busy={sending}
                aria-description={canLater ? tr('ui.sendLater.hint') : undefined}
                {...holdToLater} onContextMenu={canLater ? onSendContextMenu : undefined}>
                {props.compact ? <Icon name="send" label={tr('ui.composer.send')} /> : submitText}
              </button>
              {canLater && (
                <button type="button" className="btn btn-primary btn-sun send-later-btn" disabled={!canSend} aria-label={tr('ui.sendLater.title')} title={tr('ui.sendLater.title')}
                  aria-haspopup="menu" aria-expanded={laterOpen === 'menu'} onClick={() => (laterOpen ? setLaterOpen(null) : openLater())}>
                  <Icon name="chevronDown" />
                </button>
              )}
            </div>
          </div>
        </div>
        </ReadOnlySet>
        {!online && <p className="composer-offline" role="status"><strong>{noConnection()}</strong> {offlineExplanation(props.offlineKind ?? 'comment')}</p>}
      </form>
      {canLater && (
        <SendLaterMenu open={!!laterOpen} sheet={laterOpen === 'sheet'} anchor={splitRef} recipients={laterPeople}
          onClose={() => setLaterOpen(null)} onPick={(at) => void submit(false, at)} />
      )}
      {pollKind && (
        <PollDialog open={pollOpen} initial={poll} summary={pollKind === 'thread'} onClose={() => setPollOpen(false)}
          onAdd={(p) => { changePoll(p); setPollOpen(false); setExpanded(true); requestAnimationFrame(() => ta.current?.focus()); }} />
      )}
      <LinkDialog
        open={!!link}
        initial={link ?? { label: '', url: '', existing: false }}
        onClose={() => setLink(null)}
        onApply={(label, url) => {
          if (!link) return;
          const l = link.existing ? linkAt(link.sel.text, link.sel.start, link.sel.end) : null;
          const base: Sel = l ? { ...link.sel, start: l.from, end: l.to } : link.sel;
          setLink(null);
          commit(insertLink(base, label, url));
        }}
        onRemove={() => {
          if (!link) return;
          const l = linkAt(link.sel.text, link.sel.start, link.sel.end);
          setLink(null);
          if (l) commit(removeLink(link.sel, l));
        }}
      />
      <ConfirmDialog
        open={discardOpen}
        onClose={() => setDiscardOpen(false)}
        onConfirm={finishDiscard}
        title={kind === 'thread' ? tr('ui.composer.discardThisDraft') : tr('ui.composer.discardComment')}
        description={kind === 'thread' ? tr('ui.composer.thisActionCannotBe') : tr('ui.composer.areYouSureYou')}
        confirmLabel={tr('ui.composer.discard')}
      />
      <ConfirmDialog
        open={!!warn}
        onClose={() => setWarn(null)}
        onConfirm={() => {
          const at = pendingAt.current;
          pendingAt.current = undefined;
          void submit(true, at);
        }}
        title={warn?.kind === 'many' ? manyTitle(warn.count) : nobodyCopy.t}
        description={warn?.kind === 'many' ? manyBody(warn.count) : nobodyCopy.d}
        confirmLabel={NOTIFY_TEXT.manyAction}
        cancelLabel={NOTIFY_TEXT.manyCancel}
      />
    </>
  );
}

// Twist's small grey handle at the top right of the reply box: drag it (or use the arrow keys) to make the box taller or shorter.
// Inline the box grows upwards from the bottom of the thread; full screen it hangs from the top, so it grows downwards.
function ResizeHandle({ textarea, full, onResize }: { textarea: RefObject<HTMLTextAreaElement | null>; full: boolean; onResize: (px: number) => void }) {
  const clamp = (px: number) => Math.round(Math.min(Math.max(px, full ? 240 : 48), window.innerHeight * (full ? 0.85 : 0.6)));
  const target = () => (full ? textarea.current?.closest('form') : textarea.current) ?? null;
  const grow = full ? 1 : -1;
  const onPointerDown = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const el = target();
    if (!el) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = el.offsetHeight;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onResize(clamp(startH + grow * (ev.clientY - startY)));
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    const el = target();
    if (!el || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    onResize(clamp(el.offsetHeight + grow * (e.key === 'ArrowDown' ? 24 : -24)));
  };
  return <span className="composer-resize" role="separator" aria-orientation="horizontal" aria-label={tr('ui.composer.resize')} title={tr('ui.composer.resize')} tabIndex={0} onPointerDown={onPointerDown} onKeyDown={onKeyDown} />;
}
