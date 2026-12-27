export interface EmojiEntry {
  char: string;
  names: string;
}

export const EMOJI: EmojiEntry[] = [
  ['👍', 'thumbs up +1 yes like'], ['👎', 'thumbs down -1 no'], ['❤️', 'heart love'], ['😄', 'smile happy grin'],
  ['😂', 'joy laugh tears'], ['🎉', 'tada party celebrate hooray'], ['🙏', 'pray thanks please'], ['👀', 'eyes looking watching'],
  ['🚀', 'rocket ship launch fast'], ['✅', 'check done yes complete'], ['❌', 'cross no wrong'], ['🔥', 'fire hot lit'],
  ['💯', 'hundred perfect'], ['👏', 'clap applause'], ['🙌', 'raised hands praise'], ['🤔', 'thinking hmm'],
  ['😅', 'sweat smile phew'], ['😬', 'grimace awkward'], ['😮', 'wow surprised open mouth'], ['😢', 'cry sad tear'],
  ['😍', 'heart eyes love'], ['😎', 'cool sunglasses'], ['🙂', 'slight smile'], ['😉', 'wink'],
  ['🤝', 'handshake deal agree'], ['💪', 'muscle strong flex'], ['👋', 'wave hello hi bye'], ['🫡', 'salute'],
  ['⭐', 'star favourite'], ['💡', 'bulb idea'], ['⚠️', 'warning caution'], ['🐛', 'bug'],
  ['🛠️', 'tools fix build'], ['📌', 'pin pushpin'], ['📎', 'paperclip attachment'], ['📅', 'calendar date'],
  ['⏰', 'alarm clock time'], ['☕', 'coffee break'], ['🍕', 'pizza food'], ['🎯', 'target goal bullseye'],
  ['📈', 'chart up growth'], ['📉', 'chart down decline'], ['💬', 'speech comment'], ['🔒', 'lock secure'],
  ['🧪', 'test experiment'], ['📝', 'memo note write'], ['🤖', 'robot bot'], ['🌱', 'seedling grow'],
  ['🏁', 'finish flag'], ['➕', 'plus add'],
].map(([char, names]) => ({ char, names }));

export const QUICK_REACTIONS = ['👍', '❤️', '😄', '🎉', '👀', '🙏'];

export function searchEmoji(query: string): EmojiEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return EMOJI;
  return EMOJI.filter((e) => e.names.split(' ').some((n) => n.startsWith(q)) || e.names.includes(q));
}

export const REACTION_LIMIT = 20;

export interface EmojiUse {
  recent: string[];
  counts: Record<string, number>;
}

export interface EmojiStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const USE_KEY = 'hidoki-emoji-use';
const RECENT_MAX = 16;
const FREQUENT_MAX = 16;

function browserStorage(): EmojiStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadEmojiUse(storage: EmojiStorage | null = browserStorage()): EmojiUse {
  try {
    const raw = storage?.getItem(USE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<EmojiUse>) : {};
    return {
      recent: Array.isArray(parsed.recent) ? parsed.recent.filter((e) => typeof e === 'string') : [],
      counts: parsed.counts && typeof parsed.counts === 'object' ? parsed.counts : {},
    };
  } catch {
    return { recent: [], counts: {} };
  }
}

export function recordEmojiUse(emoji: string, storage: EmojiStorage | null = browserStorage()): EmojiUse {
  const use = loadEmojiUse(storage);
  const next: EmojiUse = {
    recent: [emoji, ...use.recent.filter((e) => e !== emoji)].slice(0, RECENT_MAX),
    counts: { ...use.counts, [emoji]: (use.counts[emoji] ?? 0) + 1 },
  };
  try {
    storage?.setItem(USE_KEY, JSON.stringify(next));
  } catch {
    /* storage full or disabled: recents stay for this session only */
  }
  return next;
}

// What Twist shows before anyone has reacted: the picker opens on a Recently used row, never an empty one.
export const DEFAULT_RECENT = ['👏', '👍', '❤️', '😂', '🎉', '😮', '😢', '👎', '👀', '✅', '👋', '➕', '👌', '🚀', '😄', '😡'];

export function recentEmoji(use: EmojiUse): string[] {
  return [...use.recent, ...DEFAULT_RECENT.filter((e) => !use.recent.includes(e))].slice(0, RECENT_MAX);
}

export function frequentEmoji(use: EmojiUse, exclude: string[] = []): string[] {
  const skip = new Set(exclude);
  return Object.entries(use.counts)
    .filter(([e, n]) => n > 1 && !skip.has(e))
    .sort((a, z) => z[1] - a[1])
    .slice(0, FREQUENT_MAX)
    .map(([e]) => e);
}

// The quick reactions row in the phone action sheet: recent emoji first, topped up from frequent ones, then a fixed set.
export const SHEET_REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '✅'];

export function quickReactions(use: EmojiUse, count = 6): string[] {
  return [...new Set([...use.recent, ...frequentEmoji(use), ...SHEET_REACTIONS])].slice(0, count);
}

export function atReactionLimit(reactions: Record<string, number[]>, emoji: string): boolean {
  const kinds = Object.entries(reactions).filter(([, u]) => u.length).length;
  return !(emoji in reactions && reactions[emoji].length) && kinds >= REACTION_LIMIT;
}

export interface GroupedEmoji {
  key: string;
  items: [string, string][];
}

export function filterEmojiGroups(groups: { key: string; items: [string, string][] }[], query: string): GroupedEmoji[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  return groups
    .map((g) => ({ key: g.key, items: g.items.filter(([, words]) => words.split(' ').some((w) => w.startsWith(q)) || words.includes(q)) }))
    .filter((g) => g.items.length);
}
