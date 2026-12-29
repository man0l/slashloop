// Shared social visibility (src/social/visibility.ts) — Prisma db is
// stubbed: team shares resolve both directions across workspace membership,
// and degrade to owner-only without an email claim.

import { describe, expect, test, mock, beforeEach } from 'bun:test';

type WorkspaceRow = { ownerId: string | null };

let sharedWithMe: WorkspaceRow[] = [];
let teammateEmails: string[] = [];
let knownUsers: Array<{ id: string }> = [];
const calls: string[] = [];

mock.module('../db.js', () => ({
  db: {
    workspace: {
      findMany: async () => {
        calls.push('workspace.findMany');
        return sharedWithMe;
      },
    },
    workspaceMember: {
      findMany: async () => {
        calls.push('workspaceMember.findMany');
        return teammateEmails.map((email) => ({ email }));
      },
    },
    user: {
      findMany: async () => {
        calls.push('user.findMany');
        return knownUsers;
      },
      upsert: async ({ create }: { create: { id: string; email: string } }) => {
        calls.push('user.upsert');
        knownUsers.push({ id: create.id });
        return create;
      },
    },
  },
}));

const { visibleOwnerIds, isInvitedMember } = await import('./visibility.js');

beforeEach(() => {
  sharedWithMe = [];
  teammateEmails = [];
  knownUsers = [];
  calls.length = 0;
});

describe('visibleOwnerIds', () => {
  test('no email claim degrades to owner-only with zero queries', async () => {
    expect(await visibleOwnerIds('u1', undefined)).toEqual(['u1']);
    expect(await visibleOwnerIds('u1', null)).toEqual(['u1']);
    expect(calls).toEqual([]);
  });

  test('member sees owners of shared workspaces', async () => {
    sharedWithMe = [{ ownerId: 'owner1' }, { ownerId: 'owner2' }, { ownerId: null }];
    expect(await visibleOwnerIds('u2', 'Mate@X.co')).toEqual(['u2', 'owner1', 'owner2']);
  });

  test('owner sees teammates resolved through the User mirror', async () => {
    teammateEmails = ['mate@x.co', 'ghost@x.co'];
    knownUsers = [{ id: 'u9' }];
    expect(await visibleOwnerIds('u1', 'owner@acme.io')).toEqual(['u1', 'u9']);
  });

  test('empty team means just yourself', async () => {
    expect(await visibleOwnerIds('u1', 'solo@x.co')).toEqual(['u1']);
  });

  test('upserts the caller mirror row so teammates resolve them later', async () => {
    // The reported bug: spoonjenny's YouTube invisible to the inviter because
    // no User row existed. After any social read, the row exists.
    expect(knownUsers).toEqual([]);
    await visibleOwnerIds('u9', 'mate@x.co');
    expect(knownUsers).toEqual([{ id: 'u9' }]);
    // …and the inviter now resolves them as a teammate.
    teammateEmails = ['mate@x.co'];
    expect(await visibleOwnerIds('u1', 'owner@acme.io')).toEqual(['u1', 'u9']);
  });
});

describe('isInvitedMember (SLA-2003)', () => {
  test('a member of someone else\'s workspace is invited', async () => {
    sharedWithMe = [{ ownerId: 'owner1' }];
    expect(await isInvitedMember('u2', 'Mate@X.co')).toBe(true);
  });

  test('an owner listed in their own workspace, or nobody, is not invited', async () => {
    sharedWithMe = [{ ownerId: 'u1' }, { ownerId: null }];
    expect(await isInvitedMember('u1', 'owner@acme.io')).toBe(false);
    sharedWithMe = [];
    expect(await isInvitedMember('u1', 'solo@x.co')).toBe(false);
  });

  test('no email claim is never invited, with zero queries', async () => {
    expect(await isInvitedMember('u1', undefined)).toBe(false);
    expect(calls).toEqual([]);
  });
});
