import { useEffect, useMemo, useRef } from 'react';
import type { NavigateFunction } from 'react-router';
import type { Id } from '../api/types.ts';
import { bindingsFor, createMatcher, isMac, isModifierKey, requestOverview, type BindingId, type HotkeyId } from '../lib/hotkeys.ts';
import { canonicalChord, isBuiltinAction, shortcutsApi, useShortcuts, type Shortcut } from '../lib/shortcuts.ts';
import { dismissToast, errorMessage, markConversationUnread, muteConversation, muteThread, setConversationRead, setDone, setPinned, setStarred, setThreadRead, toast } from '../store/actions.ts';
import { getState } from '../store/store.ts';
import { isMuted } from '../store/text.ts';
import { getListNav, isTypingTarget, listPath, type ListContext } from '../ui/nav.ts';
import { settingsState } from './settings/open.ts';
import { t as tr } from '../i18n/index.ts';

export const CHANNEL_BROWSER_EVENT = 'hidoki:channel-browser';
export const TOGGLE_SIDEBAR_EVENT = 'hidoki:toggle-sidebar';
// detail: 'search' or 'butler'.
export const PALETTE_EVENT = 'hidoki:palette';
// detail: a HotkeyId, run as if its keys were pressed (the command palette).
export const RUN_HOTKEY_EVENT = 'hidoki:run-hotkey';
// The open thread's view toggles its Thread details panel on this (the i key).
export const THREAD_DETAILS_EVENT = 'hidoki:thread-details';

export const runHotkey = (id: HotkeyId): void => void window.dispatchEvent(new CustomEvent(RUN_HOTKEY_EVENT, { detail: id }));

export interface HotkeyEnv {
  ws: Id;
  pathname: string;
  search: string;
  navigate: NavigateFunction;
  newThread: (channelId?: Id) => void;
  drawerOpen: boolean;
  closeDrawer: () => void;
}

const FOCUS = 'is-kbd-focus';
const POSTS = '.pane-main article.post, .pane-main article.msg';

const nowSec = () => Math.floor(Date.now() / 1000);

function postsOnScreen(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(POSTS)).filter((p) => !p.classList.contains('is-pending'));
}

export function focusedPost(): HTMLElement | null {
  const el = document.querySelector<HTMLElement>('.' + FOCUS);
  return el && el.isConnected ? el : null;
}

function moveCommentFocus(dir: 1 | -1): boolean {
  const posts = postsOnScreen();
  if (!posts.length) return false;
  const cur = focusedPost();
  const i = cur ? posts.indexOf(cur) : -1;
  const next = posts[i < 0 ? (dir === 1 ? 0 : posts.length - 1) : Math.max(0, Math.min(posts.length - 1, i + dir))];
  document.querySelectorAll('.' + FOCUS).forEach((p) => p.classList.remove(FOCUS));
  next.classList.add(FOCUS);
  next.tabIndex = -1;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'nearest' });
  return true;
}

export function clearCommentFocus(): void {
  document.querySelectorAll('.' + FOCUS).forEach((p) => p.classList.remove(FOCUS));
}

export function driveMenu(scope: ParentNode, label: RegExp | string, done?: (clicked: boolean) => void): void {
  // A post's own ⋯ menu, not the menu of a follow-up chip inside it.
  const trigger = scope.querySelector<HTMLButtonElement>('.post-actions [aria-haspopup="menu"], .msg-actions [aria-haspopup="menu"]')
    ?? scope.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
  if (!trigger) return done?.(false);
  const root = document.documentElement;
  root.dataset.hotkeyDrive = '1';
  trigger.click();
  let tries = 0;
  const look = () => {
    const menu = trigger.getAttribute('aria-controls') ? document.getElementById(trigger.getAttribute('aria-controls')!) : null;
    const item = menu ? Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')).find((b) => (typeof label === 'string' ? b.dataset.action === label : label.test(b.textContent?.trim() ?? ''))) : undefined;
    if (item) {
      item.click();
      delete root.dataset.hotkeyDrive;
      return done?.(true);
    }
    if (++tries < 8) return void requestAnimationFrame(look);
    if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
    delete root.dataset.hotkeyDrive;
    done?.(false);
  };
  requestAnimationFrame(look);
}

function threadBar(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.thread-bar-end');
}

function chatHead(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.pane-chat .pane-head-actions');
}

export function hotkeyContext(pathname: string) {
  return {
    thread: /\/ch\/\d+\/t\/\d+/.test(pathname),
    conversation: /\/msg\/\d+/.test(pathname),
    listNav: !!getListNav(),
    post: !!focusedPost(),
  };
}

export function placePath(ws: Id, s: Extract<Shortcut, { kind: 'place' }>['target']): string {
  switch (s.place) {
    case 'channel': return `/w/${ws}/ch/${s.id}`;
    case 'conversation': return `/w/${ws}/msg/${s.id}`;
    case 'messages': return `/w/${ws}/msg`;
    case 'search': return `/w/${ws}/search?q=${encodeURIComponent(s.query ?? '')}`;
    default: return listPath(ws, s.place);
  }
}

export async function runRoutine(s: Shortcut): Promise<void> {
  try {
    const results = await shortcutsApi.run(s.id);
    const failed = results.filter((r) => !r.ok);
    toast(failed.length
      ? { tone: 'error', message: tr('useHotkeys.routineFailed', { name: s.label || tr('useHotkeys.shortcut'), failed: failed.length, total: results.length, detail: failed[0]!.error?.message ?? '' }).trim() }
      : { message: tr('useHotkeys.routineDone', { name: s.label || tr('useHotkeys.shortcut'), count: results.length }) });
  } catch (e) {
    toast({ tone: 'error', message: tr('useHotkeys.routineDidntRun', { name: s.label || tr('useHotkeys.shortcut'), reason: errorMessage(e) }) });
  }
}

export function applicable(id: BindingId, ctx: { thread: boolean; conversation: boolean; listNav: boolean; post: boolean }): boolean {
  switch (id) {
    case 'replyReopen':
    case 'toggleSave':
    case 'toggleRead':
    case 'toggleMute':
    case 'close':
    case 'move':
    case 'togglePin':
    case 'threadDetails':
    case 'done':
    case 'notDone':
    case 'doneNext':
      return ctx.thread;
    case 'dmReply':
    case 'dmToggleRead':
    case 'dmToggleMute':
      return ctx.conversation;
    case 'nextComment':
    case 'previousComment':
      return ctx.thread || ctx.conversation;
    case 'remindMe':
      return ctx.post || ctx.thread;
    case 'commentUnread':
    case 'commentReact':
    case 'commentEdit':
    case 'commentDelete':
    case 'commentCopyText':
    case 'commentQuote':
    case 'commentFollowUp':
    case 'copyMarkdown':
      return ctx.post;
    case 'nextThread':
    case 'previousThread':
    case 'open':
      return ctx.listNav;
    case 'back':
      return ctx.thread || ctx.conversation;
    default:
      return true;
  }
}

export function useHotkeys(env: HotkeyEnv): void {
  const ref = useRef(env);
  ref.current = env;
  const { items: custom } = useShortcuts();
  const customRef = useRef(custom);
  customRef.current = custom;
  const matcher = useMemo(() => {
    const mac = isMac();
    const own = custom.map((s) => ({ id: `custom:${s.id}` as const, seq: s.keys.split(' ') }));
    // A person's own binding on q (or a sequence starting with it) wins over the built-in Quote reply,
    // and one on i, made before i opened Thread details, wins over that.
    const takesQ = own.some((o) => canonicalChord(o.seq[0]) === 'q');
    const takesI = own.some((o) => canonicalChord(o.seq[0]) === 'i');
    const builtin = bindingsFor(undefined, mac).filter((b) => !(takesQ && b.id === 'commentQuote') && !(takesI && b.id === 'threadDetails'));
    return createMatcher([...builtin, ...own], undefined, mac);
  }, [custom]);

  useEffect(() => {
    const run = (id: BindingId, e: Pick<KeyboardEvent, 'preventDefault'>): void => {
      const { ws, pathname, search, navigate, newThread } = ref.current;
      if (id.startsWith('custom:')) {
        const s = customRef.current.find((x) => `custom:${x.id}` === id);
        if (!s) return;
        e.preventDefault();
        if (s.kind === 'place') return void navigate(placePath(ws, s.target));
        if (s.kind === 'routine') return void runRoutine(s);
        return isBuiltinAction(s.target.action) ? run(s.target.action, e) : undefined;
      }
      const th = /\/ch\/(\d+)\/t\/(\d+)/.exec(pathname);
      const cv = /\/msg\/(\d+)/.exec(pathname);
      const channelId = th ? Number(th[1]) : /\/ch\/(\d+)/.test(pathname) ? Number(/\/ch\/(\d+)/.exec(pathname)![1]) : undefined;
      const openId = th ? Number(th[2]) : null;
      const convId = cv ? Number(cv[1]) : null;
      const nav = getListNav();
      const state = getState();
      const t = openId !== null ? state.threads[openId] : undefined;
      const conv = convId !== null ? state.conversations[convId] : undefined;
      const go = (to: string): void => void navigate(to);
      const stop = () => e.preventDefault();
      const backToList = () => {
        clearCommentFocus();
        go(convId !== null ? `/w/${ws}/msg` : listPath(ws, (new URLSearchParams(search).get('in') ?? 'channel') as ListContext, channelId));
      };

      switch (id) {
        case 'overview':
          stop();
          return requestOverview();
        case 'palette':
          stop();
          return void window.dispatchEvent(new CustomEvent(PALETTE_EVENT, { detail: 'search' }));
        case 'butler':
          if (!state.butler) return;
          stop();
          return void window.dispatchEvent(new CustomEvent(PALETTE_EVENT, { detail: 'butler' }));
        case 'search': {
          stop();
          const box = document.querySelector<HTMLInputElement>('[data-search-input]');
          return box ? box.focus() : go(`/w/${ws}/search`);
        }
        case 'inbox': stop(); return go(listPath(ws, 'inbox'));
        case 'inboxDone': stop(); return go(listPath(ws, 'done'));
        case 'saved': stop(); return go(listPath(ws, 'saved'));
        case 'alerts': stop(); return go(listPath(ws, 'alerts'));
        case 'followUps': stop(); return go(`/w/${ws}/follow-ups`);
        case 'messages': stop(); return go(`/w/${ws}/msg`);
        case 'inboxMentions': stop(); return go(listPath(ws, 'mentions'));
        case 'settings': stop(); return void navigate('/settings', { state: settingsState() });
        case 'channelBrowser': stop(); return void window.dispatchEvent(new Event(CHANNEL_BROWSER_EVENT));
        case 'toggleSidebar': stop(); return void window.dispatchEvent(new Event(TOGGLE_SIDEBAR_EVENT));
        case 'compose': stop(); return newThread(channelId);
        case 'undo': {
          const last = [...state.toasts].reverse().find((x) => x.action);
          if (!last) return;
          stop();
          last.action!();
          return dismissToast(last.id);
        }
        case 'nextSidebar':
        case 'previousSidebar': {
          const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('.sidebar a.side-link'));
          if (!links.length) return;
          const i = links.findIndex((l) => l.classList.contains('is-active'));
          const next = links[(i < 0 ? (id === 'nextSidebar' ? 0 : links.length - 1) : i + (id === 'nextSidebar' ? 1 : -1) + links.length) % links.length];
          stop();
          return next.click();
        }
        case 'nextThread':
        case 'previousThread': {
          if (!nav || !nav.ids.length) return;
          const i = openId !== null ? nav.ids.indexOf(openId) : -1;
          const next = id === 'nextThread' ? (i < 0 ? 0 : Math.min(nav.ids.length - 1, i + 1)) : i < 0 ? 0 : Math.max(0, i - 1);
          stop();
          nav.open(nav.ids[next], openId !== null);
          return void requestAnimationFrame(() => document.querySelector(`[data-thread-id="${nav.ids[next]}"]`)?.scrollIntoView({ block: 'nearest' }));
        }
        case 'open': {
          if (!nav || !nav.ids.length || openId !== null) return;
          stop();
          return nav.open(nav.ids[0], false);
        }
        case 'back': {
          stop();
          return backToList();
        }
        case 'nextComment':
        case 'previousComment':
          return void (moveCommentFocus(id === 'nextComment' ? 1 : -1) && stop());
        case 'replyReopen':
        case 'dmReply': {
          const el = document.querySelector<HTMLElement>('[data-composer], [data-composer-pill]');
          if (!el) return;
          stop();
          return el.hasAttribute('data-composer-pill') ? el.click() : el.focus();
        }
        case 'done':
        case 'doneNext':
        case 'notDone': {
          if (!t || openId === null) return;
          stop();
          const done = id === 'notDone' ? false : id === 'doneNext' ? true : !t.done;
          if (done !== !!t.done) void setDone(openId, done);
          const inInbox = nav && (nav.context === 'inbox-active' || nav.context === 'inbox-done');
          if (done && (id === 'doneNext' || (id === 'done' && inInbox))) {
            const idx = nav ? nav.ids.indexOf(openId) : -1;
            const nextId = nav && idx >= 0 ? nav.ids[idx + 1] ?? nav.ids[idx - 1] : undefined;
            if (nav && nextId !== undefined) nav.open(nextId, true);
            else if (inInbox) go(nav!.context === 'inbox-done' ? listPath(ws, 'done') : listPath(ws, 'inbox'));
          }
          return;
        }
        case 'remindMe': {
          // A focused comment or message first, else the open thread: its menu's Remind me item.
          const post = focusedPost();
          if (post) {
            stop();
            return driveMenu(post, 'remind');
          }
          if (!t) return;
          stop();
          return driveMenu(threadBar() ?? document, 'remind');
        }
        case 'toggleSave':
          if (!t || openId === null) return;
          stop();
          return void setStarred(openId, !t.starred);
        case 'toggleRead': {
          if (!t || openId === null) return;
          stop();
          const read = (t.lastReadObjIndex ?? -1) >= t.lastObjIndex;
          void setThreadRead(openId, !read);
          return read ? backToList() : undefined;
        }
        case 'toggleMute':
          if (!t || openId === null) return;
          stop();
          return isMuted(t.mutedUntil, nowSec()) ? void muteThread(openId, null) : driveMenu(threadBar() ?? document, /^Mute thread/);
        case 'close':
          if (!t) return;
          stop();
          return driveMenu(threadBar() ?? document, /^(Close|Reopen) thread/);
        case 'move':
          if (!t) return;
          stop();
          return driveMenu(threadBar() ?? document, /^Move thread/);
        case 'threadDetails':
          if (!t) return;
          stop();
          return void window.dispatchEvent(new Event(THREAD_DETAILS_EVENT));
        case 'togglePin':
          if (!t || openId === null) return;
          stop();
          return void setPinned(openId, !t.pinned);
        case 'dmToggleRead': {
          if (!conv || convId === null) return;
          stop();
          const read = (conv.lastReadObjIndex ?? -1) >= conv.lastObjIndex;
          void (read ? markConversationUnread(convId) : setConversationRead(convId, true));
          return read ? backToList() : undefined;
        }
        case 'dmToggleMute':
          if (!conv || convId === null) return;
          stop();
          return isMuted(conv.mutedUntil, nowSec()) ? void muteConversation(convId, null) : driveMenu(chatHead() ?? document, /^Mute/);
        case 'commentReact': {
          const post = focusedPost();
          const btn = post?.querySelector<HTMLButtonElement>('button[aria-label="Add a reaction"]');
          if (!btn) return;
          stop();
          return btn.click();
        }
        case 'commentUnread':
        case 'commentEdit':
        case 'commentDelete':
        case 'commentCopyText':
        case 'commentQuote':
        case 'commentFollowUp':
        case 'copyMarkdown': {
          const post = focusedPost();
          if (!post) return;
          if ((id === 'commentCopyText' || id === 'copyMarkdown') && window.getSelection()?.toString()) return;
          stop();
          const label = id === 'commentUnread' ? /^Mark unread/ : id === 'commentEdit' ? /^Edit (comment|message|thread)\b/ : id === 'commentDelete' ? /^Delete (comment|message)/ : id === 'commentQuote' ? 'quote' : id === 'commentFollowUp' ? 'followUp' : /^Copy text/;
          return driveMenu(post, label);
        }
        default:
      }
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || isModifierKey(e.key)) return;
      if (document.querySelector('dialog[open]')) return;
      if (isTypingTarget(e.target)) return;
      if (e.target instanceof Element && e.target.closest('[role="menu"], [role="dialog"], [role="listbox"], .popover')) return;
      if (e.key === 'Escape' && ref.current.drawerOpen) {
        ref.current.closeDrawer();
        return;
      }
      if (e.target instanceof HTMLElement && e.target.closest('button, a[href], summary, [role="button"]') && (e.key === 'Enter' || e.key === ' ')) return;
      const ctx = hotkeyContext(ref.current.pathname);
      const hit = matcher.feed(e, (id) => applicable(id, ctx));
      if (hit.id) run(hit.id, e);
      else if (hit.pending) e.preventDefault();
    };
    const onRun = (e: Event) => run((e as CustomEvent<HotkeyId>).detail, { preventDefault() {} });
    document.addEventListener('keydown', onKey);
    window.addEventListener(RUN_HOTKEY_EVENT, onRun);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener(RUN_HOTKEY_EVENT, onRun);
    };
  }, [matcher]);
}
