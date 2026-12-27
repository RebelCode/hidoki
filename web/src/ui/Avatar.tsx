import { useState } from 'react';
import type { Away, Mask, User } from '../api/types.ts';
import { activeAway, awayLine } from '../lib/away.ts';
import { imageSrc } from '../lib/files.ts';
import { t } from '../i18n/index.ts';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts.at(-1)![0] : '')).toUpperCase();
}

function hueFor(seed: string): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

type AvatarUser = Pick<User, 'id' | 'name' | 'avatarUrl'> & { away?: Away | null; timezone?: string };

// A group conversation's avatar, as Twist draws it: two members' faces, one tucked behind the other.
export function AvatarPair({ users }: { users: (AvatarUser | null | undefined)[] }) {
  return (
    <span className="avatar-pair" aria-hidden="true">
      <Avatar user={users[0]} size="s" noAway />
      <Avatar user={users[1]} size="s" noAway />
    </span>
  );
}

export function Avatar({ user, mask, size = 'm', noAway }: { user?: AvatarUser | null; mask?: Mask | null; size?: 's' | 'm' | 'l' | 'xl'; noAway?: boolean }) {
  const name = mask?.name ?? user?.name ?? t('ui.avatar.unknown');
  const src = mask?.avatarUrl ?? user?.avatarUrl;
  const profile = !mask && user ? user.id : undefined;
  // A mask's picture lives on another host; one the proxy can't show falls back to initials.
  const [broken, setBroken] = useState<string | null>(null);
  const node = src && src !== broken ? (
    <img key={src} className={'avatar avatar-' + size} src={imageSrc(src)} alt="" data-profile-user={profile} onError={() => setBroken(src)} />
  ) : (
    <span className={'avatar avatar-' + size} style={{ '--hue': hueFor(name + (user?.id ?? '')) } as React.CSSProperties} aria-hidden="true" data-profile-user={profile}>
      {initials(name)}
    </span>
  );
  const away = !mask && !noAway ? activeAway(user?.away, Date.now() / 1000) : null;
  if (!away) return node;
  return (
    <span className={'avatar-away avatar-away-' + size} title={awayLine(away, user?.timezone)}>
      {node}
      <span className="avatar-away-dot" aria-label={awayLine(away, user?.timezone)} role="img" />
    </span>
  );
}
