import type { Attachment, Id } from '../api/types.ts';
import { getState } from '../store/store.ts';
import type { NotifyState } from './notify.ts';

const DRAFT_PREFIX = 'hidoki-draft:';
const FAILED_POSTS = 'hidoki-failed-posts';

export function draftStorageKey(key: string): string {
  const id = getState().me?.id;
  return DRAFT_PREFIX + (id === undefined ? '' : id + ':') + key;
}

export function clearLocalDrafts(storage: Pick<Storage, 'length' | 'key' | 'removeItem'> = localStorage): void {
  try {
    const doomed: string[] = [FAILED_POSTS];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(DRAFT_PREFIX)) doomed.push(key);
    }
    doomed.forEach((k) => storage.removeItem(k));
  } catch {
    /* storage blocked: nothing was saved there to leak */
  }
}

// A poll added to a composer (Add poll) waits beside the text draft until the post is sent.
const POLL_SUFFIX = ':poll';

export function loadPollDraft<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(draftStorageKey(key + POLL_SUFFIX));
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function savePollDraft(key: string, poll: unknown): void {
  try {
    if (poll) localStorage.setItem(draftStorageKey(key + POLL_SUFFIX), JSON.stringify(poll));
    else localStorage.removeItem(draftStorageKey(key + POLL_SUFFIX));
  } catch {
    /* storage full or disabled: the poll stays in memory */
  }
}

// What Undo of Send later brought back besides the text and the poll: the files, already uploaded,
// and who the post would tag. Kept beside the draft until it's posted or discarded.
export interface DraftExtras {
  attachments: Attachment[];
  notify?: NotifyState;
  // A new thread's channel: the tags belong to it.
  channelId?: Id;
}
const EXTRAS_SUFFIX = ':restored';

export function loadDraftExtras(key: string): DraftExtras | null {
  try {
    const raw = localStorage.getItem(draftStorageKey(key + EXTRAS_SUFFIX));
    return raw ? (JSON.parse(raw) as DraftExtras) : null;
  } catch {
    return null;
  }
}

export function saveDraftExtras(key: string, extras: DraftExtras | null): void {
  try {
    if (extras) localStorage.setItem(draftStorageKey(key + EXTRAS_SUFFIX), JSON.stringify(extras));
    else localStorage.removeItem(draftStorageKey(key + EXTRAS_SUFFIX));
  } catch {
    /* storage full or disabled: they stay in memory */
  }
}
