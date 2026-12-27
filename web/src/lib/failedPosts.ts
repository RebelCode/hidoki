import type { Id, PostInput } from '../api/types.ts';

export interface FailedPost {
  key: string;
  userId: Id;
  threadId: Id;
  input: PostInput;
  postedAt: number;
}

const STORE = 'hidoki-failed-posts';

function read(): FailedPost[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORE);
    const list = raw ? (JSON.parse(raw) as FailedPost[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function save(list: FailedPost[]): void {
  try {
    if (list.length) globalThis.localStorage?.setItem(STORE, JSON.stringify(list));
    else globalThis.localStorage?.removeItem(STORE);
  } catch {
    /* storage full or disabled: the failed post stays in memory for this session */
  }
}

export function newFailedKey(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function rememberFailed(post: FailedPost): void {
  save([...read().filter((p) => p.key !== post.key), post]);
}

export function forgetFailed(key: string): void {
  const list = read();
  if (list.some((p) => p.key === key)) save(list.filter((p) => p.key !== key));
}

export function failedFor(userId: Id, threadId: Id): FailedPost[] {
  return read().filter((p) => p.userId === userId && p.threadId === threadId);
}
