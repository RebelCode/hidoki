import type { Role, UserKind } from '../api/types.ts';
import { t } from '../i18n/index.ts';

// The AI badge marks AI authorship (API-SPEC 3.2): an agent's own posts, and a person's posts made
// through a connected assistant, which also name the app ("via Claude"). An installed app that isn't
// an agent, like a website, gets an App badge.

type Author = { kind?: UserKind; bot?: boolean; ai?: boolean } | undefined;

export type AuthorBadgeKind = 'ai' | 'app' | 'integration' | 'bot';

export function userBadge(u: Author): 'ai' | 'app' | null {
  if (u?.kind !== 'agent') return null;
  return u.ai === false ? 'app' : 'ai';
}

export function authorBadge(p: { author: Author; mask?: unknown; ai?: boolean }): AuthorBadgeKind | null {
  if (p.mask) return 'integration';
  if (p.ai) return 'ai';
  return userBadge(p.author) ?? (p.author?.bot ? 'bot' : null);
}

// Left out when the author goes by the app's name, as an installed app does.
export function viaLabel(app: string | null | undefined, author: string): string | null {
  const name = app?.trim();
  if (!name || name.toLowerCase() === author.trim().toLowerCase()) return null;
  return t('ui.aiBadge.via', { name });
}

const TEXT = { ai: 'ui.aiBadge.ai', app: 'ui.aiBadge.app', integration: 'ui.aiBadge.integration', bot: 'ui.aiBadge.bot' } as const;
export const badgeText = (kind: AuthorBadgeKind): string => t(TEXT[kind]);

// Mirrors the server's channel visibility for an agent: a guest-level agent sees only channels it
// was added to, a member-level one public channels too. People are never filtered here.
export function agentCanSee(u: { id: number; kind?: UserKind; role?: Role }, channel: { public: boolean; memberIds?: number[] } | undefined): boolean {
  if (u.kind !== 'agent' || !channel || !channel.memberIds) return true;
  if (channel.memberIds.includes(u.id)) return true;
  return channel.public && !!u.role && u.role !== 'GUEST';
}

export function AuthorBadge({ kind }: { kind: AuthorBadgeKind | null }) {
  if (!kind) return null;
  if (kind === 'ai') return <span className="badge badge-ai" title={t('ui.aiBadge.aiAgent')}>{badgeText(kind)}</span>;
  return <span className="badge">{badgeText(kind)}</span>;
}
