// The phone tab bar's rules, kept free of React and the DOM so they can be tested in node.

export type TabId = 'inbox' | 'channels' | 'messages' | 'you';

export const TABS: readonly TabId[] = ['inbox', 'channels', 'messages', 'you'];

// The width at which the side menu gives way to the tab bar. It depends on space, not input.
export const PHONE_QUERY = '(max-width: 47.99rem)';

const ROOTS: Record<TabId, string> = { inbox: 'inbox', channels: 'channels', messages: 'msg', you: 'you' };

export function tabRoot(ws: number, tab: TabId): string {
  return `/w/${ws}/${ROOTS[tab]}`;
}

// The part of the path after /w/:ws, without a leading slash.
function rest(pathname: string): string | null {
  const m = /^\/w\/\d+(?:\/(.*))?$/.exec(pathname.replace(/\/+$/, ''));
  return m ? (m[1] ?? '') : null;
}

// Screens that keep their own Back button and so have no tab bar.
export function isDetailPath(pathname: string): boolean {
  const r = rest(pathname);
  return r !== null && (/^ch\/\d+\/t\/\d+/.test(r) || /^msg\/\d+/.test(r) || /^approvals\/\d+/.test(r));
}

export function showsTabBar(pathname: string): boolean {
  return rest(pathname) !== null && !isDetailPath(pathname);
}

// Which tab a page belongs to. Search belongs to none.
export function currentTab(pathname: string): TabId | null {
  const r = rest(pathname);
  if (r === null) return null;
  const first = r.split('/')[0];
  if (first === 'inbox' || first === 'mentions' || first === 'approvals') return 'inbox';
  if (first === 'channels' || first === 'saved' || first === 'follow-ups' || first === 'alerts' || first === 'ch') return 'channels';
  if (first === 'msg') return 'messages';
  if (first === 'you') return 'you';
  return null;
}

export function badgeText(n: number): string {
  return n > 99 ? '99+' : String(n);
}

export type TabStorage = Pick<Storage, 'getItem' | 'setItem'>;

const key = (ws: number, tab: TabId) => `hidoki-tab-last:${ws}:${tab}`;

// Remember a list page as the place its tab goes back to. Detail screens and Search are not list pages.
export function rememberTabPath(storage: TabStorage | null, ws: number, pathname: string, search = ''): void {
  const tab = currentTab(pathname);
  if (!storage || !tab || isDetailPath(pathname)) return;
  try {
    storage.setItem(key(ws, tab), pathname + search);
  } catch {
    // Private mode or a full store: the tab just goes to its root.
  }
}

// Where tapping a tab goes: its root when you are on it, otherwise the last list page you had open in it.
export function tabTarget(storage: TabStorage | null, ws: number, tab: TabId, onTab: boolean): string {
  if (onTab || !storage) return tabRoot(ws, tab);
  let saved: string | null = null;
  try {
    saved = storage.getItem(key(ws, tab));
  } catch {
    saved = null;
  }
  return saved && saved.startsWith(`/w/${ws}/`) && currentTab(saved.split('?')[0]) === tab ? saved : tabRoot(ws, tab);
}

type FieldLike = { tagName?: string; type?: string; isContentEditable?: boolean; readOnly?: boolean; disabled?: boolean };

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);

// A field that brings up the on-screen keyboard: a text input, a textarea or a contenteditable element.
export function isTextEntry(el: FieldLike | null | undefined): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? '').toLowerCase();
  if (tag === 'textarea') return !el.readOnly && !el.disabled;
  if (tag === 'input') return !NON_TEXT_INPUTS.has((el.type ?? 'text').toLowerCase()) && !el.readOnly && !el.disabled;
  return false;
}
