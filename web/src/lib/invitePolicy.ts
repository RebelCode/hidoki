import type { Role, Workspace } from '../api/types.ts';

// The roles you may invite someone as. Admins invite as anyone; a member invites members and guests
// unless the team turned that off (Twist's Security settings); a guest never invites.
export function invitableRoles(workspace: Pick<Workspace, 'role' | 'preventInviting' | 'preventGuests'> | undefined): Role[] {
  if (workspace?.role === 'ADMIN') return ['ADMIN', 'USER', 'GUEST'];
  if (workspace?.role !== 'USER' || workspace.preventInviting) return [];
  return workspace.preventGuests ? ['USER'] : ['USER', 'GUEST'];
}
