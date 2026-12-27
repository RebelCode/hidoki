import type { Agent, Channel, Id, Role, WorkspaceUser } from '../../api/types.ts';
import { AGENT_SCOPE_GROUP, SCOPE_GROUPS } from '../settings/credentials.ts';
import { joinList, t } from '../../i18n/index.ts';

// Agent keys get read and write scopes plus the agent ones; admin scopes do nothing for an agent,
// which never administers a workspace.
export const AGENT_SCOPE_GROUPS = [...SCOPE_GROUPS.filter((g) => g.id !== 'admin'), AGENT_SCOPE_GROUP];

export const DEFAULT_AGENT_SCOPES = ['workspace:read', 'users:read', 'channels:read', 'threads:read', 'threads:write', 'events:read'];

export function canCreateAgents(role: Role | undefined, membersAllowed: boolean): boolean {
  return role === 'ADMIN' || (role === 'USER' && membersAllowed);
}

export const canManageAgent = (a: Pick<Agent, 'ownerId'>, meId: Id | undefined, admin: boolean) => admin || (meId !== undefined && a.ownerId === meId);

export function agentSummary(a: Pick<Agent, 'status' | 'lastActiveAt'>, ownerName: string | undefined, fmt: (at: number) => string): string {
  return [
    ownerName ? t('admin.agents.ownedBy', { ownerName }) : t('admin.agents.noOwner'),
    // A paused agent carries a Paused badge next to its name, so the line says so only when active.
    ...(a.status === 'paused' ? [] : [t('admin.agents.active')]),
    a.lastActiveAt ? t('admin.agents.lastActive', { fmt: fmt(a.lastActiveAt) }) : t('admin.agents.notUsedYet'),
  ].join(' · ');
}

// An agent key reaches only the channels its owner can see (the server intersects them at each use),
// so adding an agent to a channel its owner can't see is worth a warning. Unknown membership: no warning.
export function ownerCantSee(channel: Pick<Channel, 'public' | 'memberIds'>, owner: Pick<WorkspaceUser, 'id' | 'role'> | undefined): boolean {
  if (!owner) return false;
  if (channel.public) return owner.role === 'GUEST';
  return channel.memberIds !== undefined && !channel.memberIds.includes(owner.id);
}

export function ownerReachWarning(ownerName: string | null, channelNames: readonly string[]): string | null {
  if (!channelNames.length) return null;
  const list = joinList(channelNames.map((n) => '#' + n));
  return ownerName === null ? t('admin.agents.ownerWarningYou', { list }) : t('admin.agents.ownerWarning', { owner: ownerName, list });
}

// Ordered for scanning: active before paused, then by name.
export function sortAgents<T extends Pick<Agent, 'status' | 'name'>>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => Number(a.status === 'paused') - Number(b.status === 'paused') || a.name.localeCompare(b.name));
}
