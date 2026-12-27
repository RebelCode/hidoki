import { describe, expect, it } from 'vitest';
import { invitableRoles } from './invitePolicy.ts';

describe('invitableRoles', () => {
  it('lets an admin invite anyone, whatever the team rules say', () => {
    expect(invitableRoles({ role: 'ADMIN', preventInviting: true, preventGuests: true })).toEqual(['ADMIN', 'USER', 'GUEST']);
  });

  it('lets a member invite members and guests when the team allows it', () => {
    expect(invitableRoles({ role: 'USER' })).toEqual(['USER', 'GUEST']);
    expect(invitableRoles({ role: 'USER', preventGuests: true })).toEqual(['USER']);
  });

  it('lets a member invite nobody once Prevent members from inviting others is on', () => {
    expect(invitableRoles({ role: 'USER', preventInviting: true })).toEqual([]);
  });

  it('never lets a guest, or someone without a role, invite', () => {
    expect(invitableRoles({ role: 'GUEST' })).toEqual([]);
    expect(invitableRoles(undefined)).toEqual([]);
  });
});
