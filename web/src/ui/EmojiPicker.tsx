import { useEffect, useMemo, useRef, useState } from 'react';
import { filterEmojiGroups, frequentEmoji, loadEmojiUse, recentEmoji, recordEmojiUse, type EmojiUse } from '../lib/emoji.ts';
import { t } from '../i18n/index.ts';
import { Icon } from './Icon.tsx';

const TAB_PATH: Record<string, string> = {
  recent: 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 7v5.2l3.6 2.3',
  people: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01',
  animals: 'M7.5 8.5C6 7 5 8 4.5 10c-.4 2 .3 3.6 1.5 4.3M16.5 8.5C18 7 19 8 19.5 10c.4 2-.3 3.6-1.5 4.3M8 8c1.2-.7 2.6-1 4-1s2.8.3 4 1c.8 3 .5 6.5-1 8.5-.8 1-1.8 1.5-3 1.5s-2.2-.5-3-1.5C7.5 14.5 7.2 11 8 8zM10 12h.01M14 12h.01M11 15.2c.6.4 1.4.4 2 0',
  food: 'M4 7.5c5.3-3.3 10.7-3.3 16 0L12 20.5zM10 11h.01M13.5 13.5h.01',
  travel: 'M2.5 12.5l8-1.5L15 4.5c.6-.7 1.8-.3 1.6.6L15.5 11l5-1.3c.9-.2 1.3 1 .4 1.4L15.5 14l1 5.5-1.3.9-3-4.7-5.7 1.5z',
  activities: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 3v18M3 12h18M5.6 5.6c2.5 2.5 2.5 10.3 0 12.8M18.4 5.6c-2.5 2.5-2.5 10.3 0 12.8',
  objects: 'M9.5 17.5h5M10 20.5h4M12 3.5a5.5 5.5 0 0 0-3.2 10c.6.5.7 1.2.7 2h5c0-.8.1-1.5.7-2A5.5 5.5 0 0 0 12 3.5z',
  symbols: 'M12 20s-8-4.8-8-10.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8 2.5C20 15.2 12 20 12 20z',
  flags: 'M5.5 21V4M5.5 5h11l-2 3.5 2 3.5h-11',
};

function TabIcon({ name }: { name: string }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={TAB_PATH[name] ?? TAB_PATH.people} />
    </svg>
  );
}

export const EMOJI_GROUP_LABEL: Record<string, string> = {
  get people() { return t('ui.emojiPicker.peopleSmileys'); },
  get animals() { return t('ui.emojiPicker.animalsNature'); },
  get food() { return t('ui.emojiPicker.foodDrink'); },
  get travel() { return t('ui.emojiPicker.travelPlaces'); },
  get activities() { return t('ui.emojiPicker.activities'); },
  get objects() { return t('ui.emojiPicker.objects'); },
  get symbols() { return t('ui.emojiPicker.symbols'); },
  get flags() { return t('ui.emojiPicker.flags'); },
};

type Groups = { key: string; items: [string, string][] }[];

export function EmojiPicker({ onPick, canPick, seedRecent }: { onPick: (emoji: string) => void; canPick?: (emoji: string) => boolean; seedRecent?: boolean }) {
  const [groups, setGroups] = useState<Groups | null>(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState('');
  const [use, setUse] = useState<EmojiUse>(() => loadEmojiUse());
  const [blocked, setBlocked] = useState(false);
  const [active, setActive] = useState('recent');
  const scroller = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    import('../lib/emoji-data.ts').then((m) => live && setGroups(m.EMOJI_GROUPS), () => live && setFailed(true));
    search.current?.focus({ preventScroll: true });
    return () => {
      live = false;
    };
  }, []);

  const shown = useMemo(() => (groups ? filterEmojiGroups(groups, q) : []), [groups, q]);
  const recent = useMemo(() => (seedRecent ? recentEmoji(use) : use.recent), [use, seedRecent]);
  const frequent = useMemo(() => frequentEmoji(use, recent), [use, recent]);
  const searching = q.trim() !== '';

  const pick = (emoji: string) => {
    if (canPick && !canPick(emoji)) {
      setBlocked(true);
      return;
    }
    setUse(recordEmojiUse(emoji));
    onPick(emoji);
  };

  const jump = (key: string) => {
    setActive(key);
    scroller.current?.querySelector('[data-group="' + key + '"]')?.scrollIntoView({ block: 'start' });
  };
  // The tab for the section at the top of the list, so the row opens on the clock and follows the scroll.
  const follow = () => {
    const box = scroller.current;
    if (!box) return;
    let key = '';
    for (const s of box.querySelectorAll<HTMLElement>('[data-group]')) {
      if (s.offsetTop - box.offsetTop <= box.scrollTop + 8) key = s.dataset.group ?? key;
    }
    if (key) setActive(key === 'frequent' ? 'recent' : key);
  };

  const grid = (list: string[], title: string, key: string) => (
    <section key={key} data-group={key} className="emoji-section">
      <h3 className="emoji-group-title">{title}</h3>
      <div className="emoji-grid" role="group" aria-label={title}>
        {list.map((e) => (
          <button key={e} type="button" className="emoji-btn" onClick={() => pick(e)}>{e}</button>
        ))}
      </div>
    </section>
  );

  return (
    <div className="emoji-picker">
      <label className="search-field emoji-search">
        <Icon name="search" />
        <input ref={search} className="input" type="search" placeholder={t('ui.emojiPicker.search')} aria-label={t('ui.emojiPicker.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      {!searching && groups && (
        <div className="emoji-tabs" role="tablist" aria-label={t('ui.emojiPicker.emojiCategories')}>
          {recent.length > 0 && <button type="button" className={'emoji-tab' + (active === 'recent' ? ' is-active' : '')} aria-pressed={active === 'recent'} title={t('ui.emojiPicker.recentlyUsed')} aria-label={t('ui.emojiPicker.recentlyUsed')} onClick={() => jump('recent')}><TabIcon name="recent" /></button>}
          {groups.map((g) => (
            <button key={g.key} type="button" className={'emoji-tab' + (active === g.key ? ' is-active' : '')} aria-pressed={active === g.key} title={EMOJI_GROUP_LABEL[g.key]} aria-label={EMOJI_GROUP_LABEL[g.key]} onClick={() => jump(g.key)}><TabIcon name={g.key} /></button>
          ))}
        </div>
      )}
      {blocked && <p className="emoji-note" role="status">{t('ui.emojiPicker.youVeReachedThe')}</p>}
      <div className="emoji-scroll" ref={scroller} onScroll={follow}>
        {failed && <p className="emoji-note" role="alert">{t('ui.emojiPicker.aGlitchInThe')}</p>}
        {!failed && !groups && <p className="emoji-note muted">{t('ui.emojiPicker.loading')}</p>}
        {!searching && recent.length > 0 && grid(recent, t('ui.emojiPicker.recentlyUsed'), 'recent')}
        {!searching && frequent.length > 0 && grid(frequent, t('ui.emojiPicker.frequentlyUsed'), 'frequent')}
        {shown.map((g) => grid(g.items.map(([c]) => c), EMOJI_GROUP_LABEL[g.key] ?? g.key, g.key))}
        {groups && searching && shown.length === 0 && <p className="emoji-note">{t('ui.emojiPicker.noEmojiFound')}</p>}
      </div>
    </div>
  );
}
