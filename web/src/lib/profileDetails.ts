import type { User } from '../api/types.ts';

export interface ProfileDetails {
  about: string;
  contact: string[];
  email: string | null;
}

// What a profile shows about someone besides their name and role. The email only appears when the
// person turned on Display email on profile, or when it's your own.
export function profileDetails(user: Pick<User, 'id' | 'email' | 'about' | 'contact' | 'displayEmail'>, viewerId: number | undefined): ProfileDetails {
  const shown = (user.id === viewerId || !!user.displayEmail) && !!user.email && !user.email.endsWith('.invalid');
  return {
    about: (user.about ?? '').trim(),
    contact: (user.contact ?? '').split('\n').map((l) => l.trim()).filter(Boolean),
    email: shown ? user.email! : null,
  };
}
