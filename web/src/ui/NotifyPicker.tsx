import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Group, Id, User } from '../api/types.ts';
import { addTag, NOTIFY_TEXT, notifyTokens, removeToken, tagOptions, type NotifyState, type NotifyToken, type TagOption } from '../lib/notify.ts';
import { Avatar } from './Avatar.tsx';
import { Icon } from './Icon.tsx';
import { Popover } from './Popover.tsx';
import { t } from '../i18n/index.ts';

// Twist's "everyone who interacted" glyph: a bulleted list.
function ListGlyph() {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M10.5 7.5h8M10.5 12h8M10.5 16.5h8" />
      <circle cx="6" cy="7.5" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

function Badge({ kind }: { kind: 'interacted' | 'channel' | 'group' }) {
  return (
    <span className={'notify-badge notify-badge-' + (kind === 'group' ? 'custom' : kind)} aria-hidden="true">
      {kind === 'interacted' ? <ListGlyph /> : <Icon name={kind === 'channel' ? 'hash' : 'users'} />}
    </span>
  );
}

// Who a chip reaches, as Twist shows it from the chevron: a plain list of people.
function Chip({ token, userById, open, onOpen, onRemove, defaultKind }: { defaultKind: 'interacted' | 'channel'; token: NotifyToken; userById: (id: Id) => User | undefined; open: boolean; onOpen: (open: boolean) => void; onRemove: () => void }) {
  const remove = t('ui.notifyPicker.remove', { name: token.label });
  const members = token.kind === 'user' ? undefined : token.memberIds?.map(userById).filter((u): u is User => !!u);
  const user = token.kind === 'user' ? userById(token.id) : undefined;
  return (
    <div className="anchor notify-chip">
      {members?.length ? (
        <button type="button" data-popover-trigger className="notify-btn" onClick={() => onOpen(!open)} aria-expanded={open}>
          {token.kind !== 'user' && <Badge kind={token.kind === 'interacted' ? defaultKind : token.kind} />}
          <span className="notify-label">{token.label}</span>
          <Icon name="chevronDown" />
        </button>
      ) : (
        <span className="notify-btn">
          {token.kind === 'user' ? (user ? <Avatar user={user} size="s" noAway /> : null) : <Badge kind={token.kind === 'interacted' ? defaultKind : token.kind} />}
          <span className="notify-label">{token.label}</span>
        </span>
      )}
      <button type="button" className="notify-clear" onClick={onRemove} aria-label={remove} title={remove}>
        <Icon name="close" />
      </button>
      {members?.length ? (
        <Popover open={open} onClose={() => onOpen(false)} className="notify-popover notify-members" label={token.label} floating placement="down">
          <ul className="notify-people">
            {members.map((u) => (
              <li key={u.id}><Avatar user={u} size="s" noAway /><span>{u.name}</span></li>
            ))}
          </ul>
        </Popover>
      ) : null}
    </div>
  );
}

// Twist's tag row: a Tag button that adds people, groups or a whole audience by typing their name,
// then one chip per audience. Each chip's chevron lists who it reaches; its × removes it.
export function NotifyPicker({ value, onChange, defaultKind = 'interacted', defaultLabel, defaultPeople, channelPeople, people, groups, userById, searchPlaceholder, open, onOpenChange }: {
  value: NotifyState;
  onChange: (next: NotifyState) => void;
  defaultKind?: 'interacted' | 'channel';
  defaultLabel: string;
  defaultPeople?: Id[];
  channelPeople?: Id[];
  people: User[];
  groups: Group[];
  userById: (id: Id) => User | undefined;
  searchPlaceholder: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [panel, setPanel] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const show = (next: string | null) => {
    setPanel(next);
    onOpenChange(next !== null);
  };
  const tagging = open && panel === 'tag';
  const tokens = notifyTokens(value, { defaultLabel, defaultPeople, channelPeople, groupById: (id) => groups.find((g) => g.id === id), userName: (id) => userById(id)?.name ?? '?' });
  const channelLabel = channelPeople?.length ? t('lib.notify.everyoneInChannelCount', { length: channelPeople.length }) : NOTIFY_TEXT.everyone;
  const options = useMemo(() => (tagging ? tagOptions(value, q, { defaultLabel, channelLabel, groups, people }) : []), [tagging, value, q, defaultLabel, channelLabel, groups, people]);
  const pick = (o: TagOption) => {
    onChange(addTag(value, o));
    setQ('');
    setActive(0);
    input.current?.focus();
  };
  const startTagging = () => {
    setQ('');
    setActive(0);
    show('tag');
    requestAnimationFrame(() => input.current?.focus());
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (options.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = options[Math.min(active, options.length - 1)];
      if (o) pick(o);
    } else if (e.key === 'Backspace' && !q && tokens.length) {
      onChange(removeToken(value, tokens[tokens.length - 1]));
    }
  };
  return (
    <div className="notify-row">
      <button type="button" className="composer-tag" onClick={startTagging} title={NOTIFY_TEXT.tooltip} aria-label={NOTIFY_TEXT.tooltip} aria-expanded={tagging}>{t('ui.composer.tag')}</button>
      {tokens.map((token) => (
        <Chip key={token.key} defaultKind={defaultKind} token={token} userById={userById} open={open && panel === token.key} onOpen={(o) => show(o ? token.key : null)} onRemove={() => onChange(removeToken(value, token))} />
      ))}
      {!tokens.length && !tagging && <span className="muted small notify-nobody">{NOTIFY_TEXT.nobody}</span>}
      {tagging && (
        <div className="anchor notify-tagger">
          <input
            ref={input}
            data-popover-trigger
            className="notify-tag-input"
            value={q}
            onChange={(e) => { setQ(e.target.value); setActive(0); }}
            onKeyDown={onKey}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            role="combobox"
            aria-expanded="true"
            aria-controls="notify-tag-options"
            aria-activedescendant={options[active] ? 'notify-tag-' + options[active].key : undefined}
            autoComplete="off"
          />
          <Popover open onClose={() => show(null)} className="notify-popover" label={NOTIFY_TEXT.tooltip} floating placement="down">
            <ul id="notify-tag-options" className="notify-people" role="listbox">
              {options.map((o, i) => (
                <li key={o.key} id={'notify-tag-' + o.key} role="option" aria-selected={i === active} className={i === active ? 'is-active' : undefined} onPointerDown={(e) => e.preventDefault()} onClick={() => pick(o)}>
                  {o.kind === 'user' ? (userById(o.id) ? <Avatar user={userById(o.id)!} size="s" noAway /> : null) : <Badge kind={o.kind === 'interacted' ? defaultKind : o.kind} />}
                  <span>{o.label}</span>
                  {o.kind === 'group' && <span className="muted small">{t('ui.notifyPicker.people', { count: o.count })}</span>}
                </li>
              ))}
              {!options.length && <li className="muted small people-empty">{t('ui.notifyPicker.nobodyMatches', { q })}</li>}
            </ul>
          </Popover>
        </div>
      )}
    </div>
  );
}
