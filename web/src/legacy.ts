import { BRAND } from './brand.ts';

// The names from before the rename to Hidoki. Nothing else in the web app spells them.

// Builds before the rename kept drafts, the theme, the push subscription and the rest of this
// browser's state under filo-* and filo.* keys. Each is moved to its hidoki name once (a value
// already under the new name wins) and the old key is deleted, so later runs find nothing to move.
const LEGACY = 'filo';
// Dev shells from before the rename may still export the server port under the old prefix (vite.config.ts).
export const LEGACY_ENV_PREFIX = 'FILO_';

type KeyStore = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

export function migrateLegacyStorage(storage: KeyStore): number {
  let moved = 0;
  try {
    const legacy: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && (key.startsWith(LEGACY + '-') || key.startsWith(LEGACY + '.'))) legacy.push(key);
    }
    for (const key of legacy) {
      const next = BRAND.slug + key.slice(LEGACY.length);
      const value = storage.getItem(key);
      if (value !== null && storage.getItem(next) === null) storage.setItem(next, value);
      storage.removeItem(key);
      moved++;
    }
  } catch {
    // Storage is blocked or full: the old keys stay and the next load tries again.
  }
  return moved;
}

// Imported first in main.tsx, so this runs before any module reads its key. The app keeps no
// IndexedDB data, and the service worker's caches never carried the old name, so storage is all.
if (typeof window !== 'undefined') {
  for (const area of ['localStorage', 'sessionStorage'] as const) {
    try {
      migrateLegacyStorage(window[area]);
    } catch {
      // The storage area itself is blocked: there's nothing to migrate.
    }
  }
}
