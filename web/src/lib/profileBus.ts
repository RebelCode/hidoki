import type { Id } from '../api/types.ts';

export type ProfileOpener = (userId: Id, anchor: HTMLElement | null) => void;

let opener: ProfileOpener | null = null;

export function setProfileOpener(fn: ProfileOpener | null): () => void {
  opener = fn;
  return () => {
    if (opener === fn) opener = null;
  };
}

export function openProfile(userId: Id, anchor: HTMLElement | null): void {
  opener?.(userId, anchor);
}

const INTERACTIVE = 'a[href], button, input, select, textarea, [role="menuitem"], [data-no-profile]';

export function profileTarget(from: EventTarget | null): { userId: Id; el: HTMLElement } | null {
  if (!(from instanceof Element)) return null;
  const el = from.closest<HTMLElement>('[data-profile-user], .mention[data-kind="user"][data-id]');
  if (!el) return null;
  const id = Number(el.dataset.profileUser ?? el.dataset.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  if (el.classList.contains('avatar') && !el.closest('.post, .msg, .profile-pop')) return null;
  const outer = el.parentElement?.closest(INTERACTIVE);
  if (outer && !el.matches('.mention, .post-author')) return null;
  if (outer && el.matches('.mention') && outer.matches('button, [role="menuitem"]')) return null;
  return { userId: id, el };
}
