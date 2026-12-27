import type { Attachment, Id, PostInput } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { draftStorageKey, loadDraftExtras, loadPollDraft, saveDraftExtras, savePollDraft } from './drafts.ts';
import { DEFAULT_NOTIFY, notifyFromPayload, type NotifyState } from './notify.ts';
import { pollDraftOf, type PollDraft } from './polls.ts';

type QuoteListener = (markdown: string) => void;
type FocusListener = () => void;

const quoteListeners = new Map<string, Set<QuoteListener>>();
const focusListeners = new Map<string, Set<FocusListener>>();
const drafts = new Map<string, () => boolean>();

function add<T>(map: Map<string, Set<T>>, key: string, fn: T): () => void {
  const set = map.get(key) ?? new Set<T>();
  set.add(fn);
  map.set(key, set);
  return () => void set.delete(fn);
}

const draftListeners = new Set<() => void>();

export function onDraftChange(fn: () => void): () => void {
  draftListeners.add(fn);
  return () => void draftListeners.delete(fn);
}

export function notifyDraftChange(): void {
  draftListeners.forEach((fn) => fn());
}

const pendingQuotes = new Map<string, string[]>();
let pendingFocus = new Set<string>();

export function onQuote(draftKey: string, fn: QuoteListener): () => void {
  const off = add(quoteListeners, draftKey, fn);
  const queued = pendingQuotes.get(draftKey);
  if (queued) {
    pendingQuotes.delete(draftKey);
    queued.forEach(fn);
  }
  return off;
}

export function onFocusRequest(draftKey: string, fn: FocusListener): () => void {
  const off = add(focusListeners, draftKey, fn);
  if (pendingFocus.delete(draftKey)) fn();
  return off;
}

export function registerDraftProbe(draftKey: string, probe: () => boolean): () => void {
  drafts.set(draftKey, probe);
  return () => {
    if (drafts.get(draftKey) === probe) drafts.delete(draftKey);
  };
}

export function quoteInto(draftKey: string, markdown: string): void {
  const ls = quoteListeners.get(draftKey);
  if (ls?.size) ls.forEach((fn) => fn(markdown));
  else pendingQuotes.set(draftKey, [...(pendingQuotes.get(draftKey) ?? []), markdown]);
}

export function focusComposer(draftKey: string): void {
  const ls = focusListeners.get(draftKey);
  if (ls?.size) ls.forEach((fn) => fn());
  else pendingFocus.add(draftKey);
}

// Undo of Send later: the post goes back into the composer it came from, or into its saved draft
// when that composer isn't open, so it's there the next time it is.
export interface RestoredDraft {
  text: string;
  attachments: Attachment[];
  poll: PollDraft | null;
  notify: NotifyState;
  channelId?: Id;
}

export const restoredFrom = (input: PostInput, meId: Id | undefined, channelId?: Id): RestoredDraft => ({
  text: input.content,
  attachments: input.attachments ?? [],
  poll: input.poll ? pollDraftOf(input.poll) : null,
  notify: notifyFromPayload(input, meId) ?? DEFAULT_NOTIFY,
  channelId,
});

const join = (a: string, b: string) => (!b ? a : a.trim() ? a + '\n\n' + b : b);

// What's already being written stays, above what comes back. A post holds one poll, so when both have
// one the returning poll comes back as text.
export function mergeRestored(text: string, poll: PollDraft | null, back: RestoredDraft): { text: string; poll: PollDraft | null } {
  const all = join(text, back.text);
  if (!poll || !back.poll) return { text: all, poll: poll ?? back.poll };
  const asText = [tr('polls.chip', { question: back.poll.question }), ...back.poll.options.map((o) => '- ' + o)].join('\n');
  return { text: join(all, asText), poll };
}

type RestoreListener = (draft: RestoredDraft) => void;
const restoreListeners = new Map<string, Set<RestoreListener>>();

export const extrasOf = (already: Attachment[] = [], back: RestoredDraft) => ({ attachments: [...already, ...back.attachments], notify: back.notify, channelId: back.channelId });

export function onRestore(draftKey: string, fn: RestoreListener): () => void {
  return add(restoreListeners, draftKey, fn);
}

export function restoreDraft(draftKey: string, draft: RestoredDraft): void {
  const ls = restoreListeners.get(draftKey);
  if (ls?.size) return void ls.forEach((fn) => fn(draft));
  try {
    const merged = mergeRestored(localStorage.getItem(draftStorageKey(draftKey)) ?? '', loadPollDraft<PollDraft>(draftKey), draft);
    localStorage.setItem(draftStorageKey(draftKey), merged.text);
    savePollDraft(draftKey, merged.poll);
    saveDraftExtras(draftKey, extrasOf(loadDraftExtras(draftKey)?.attachments, draft));
  } catch {
    /* storage disabled: nothing to put it in */
  }
  notifyDraftChange();
}

// A template picked in the new-thread form replaces the composer's text.
type ReplaceListener = (text: string) => void;
const replaceListeners = new Map<string, Set<ReplaceListener>>();

export function onReplace(draftKey: string, fn: ReplaceListener): () => void {
  return add(replaceListeners, draftKey, fn);
}

export function replaceDraft(draftKey: string, text: string): void {
  const ls = replaceListeners.get(draftKey);
  if (ls?.size) return void ls.forEach((fn) => fn(text));
  try {
    if (text) localStorage.setItem(draftStorageKey(draftKey), text);
    else localStorage.removeItem(draftStorageKey(draftKey));
  } catch {
    /* storage disabled */
  }
  notifyDraftChange();
}

export function hasDraft(draftKey: string): boolean {
  const probe = drafts.get(draftKey);
  if (probe) return probe();
  try {
    return (localStorage.getItem(draftStorageKey(draftKey)) ?? '').trim().length > 0 || !!loadPollDraft(draftKey) || !!loadDraftExtras(draftKey)?.attachments.length;
  } catch {
    return false;
  }
}

export function resetComposerBus(): void {
  quoteListeners.clear();
  focusListeners.clear();
  restoreListeners.clear();
  replaceListeners.clear();
  drafts.clear();
  draftListeners.clear();
  pendingQuotes.clear();
  pendingFocus = new Set();
}
