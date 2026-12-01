import { createInMemoryOrganizationalUnitPrisma } from './create-in-memory-organizational-unit-prisma';
import {
  bumpOrganizationalUnitPrincipalVersions,
  organizationalUnitPrincipalInvalidationKey,
  organizationalUnitPrincipalInvalidationNamespace,
  readOrganizationalUnitPrincipalInvalidationKey,
  scheduleOrganizationalUnitPrincipalInvalidation,
} from './organizational-unit-principal-invalidation';

/*
  W2.60 (`BA-organizational-units-05`): the durable half must be provable without
  Redis or a database.

  - the fence (`authzVersion`) is bumped by the writer's own client and the new
    values are what the message carries — a scheduled revision that the write did
    not commit would point the cache at a version nobody holds;
  - the key is per subject, because one principal context is re-read once even
    when several units changed;
  - a writer without the outbox still fences (the message is only the prompt
    path), and an unreadable key is a dead-letter, not an infinite retry.
*/
describe('organizational unit principal invalidation (W2.60)', () => {
  function createPrisma() {
    const memory = createInMemoryOrganizationalUnitPrisma();
    memory.seedUser({
      id: 'user-1',
      email: 'user-1@example.com',
      displayName: 'User One',
      organizationalUnitId: null,
      isLocalOnly: true,
      entraObjectId: null,
      localPasswordHash: null,
    });
    memory.seedUser({
      id: 'user-2',
      email: 'user-2@example.com',
      displayName: 'User Two',
      organizationalUnitId: null,
      isLocalOnly: true,
      entraObjectId: null,
      localPasswordHash: null,
    });
    return memory;
  }

  it('names the topic the outbox delivers and keeps the key per subject', () => {
    expect(organizationalUnitPrincipalInvalidationNamespace).toBe(
      'authz.organizational-unit',
    );
    expect(organizationalUnitPrincipalInvalidationKey('user-1')).toBe('user:user-1');
    expect(readOrganizationalUnitPrincipalInvalidationKey('user:user-1')).toBe('user-1');
    // Anything else is not ours: the dispatcher dead-letters it.
    expect(readOrganizationalUnitPrincipalInvalidationKey('group:g-1')).toBeNull();
    expect(readOrganizationalUnitPrincipalInvalidationKey('user:   ')).toBeNull();
  });

  it('bumps the fence in the caller’s client and returns the committed versions', async () => {
    const memory = createPrisma();

    const committed = await bumpOrganizationalUnitPrincipalVersions(
      memory.prisma as never,
      ['user-2', 'user-1', 'user-2'],
    );

    expect(committed).toEqual([
      { userId: 'user-1', authzVersion: 2 },
      { userId: 'user-2', authzVersion: 2 },
    ]);
    // The bump is visible on the stored rows, not only in the return value.
    expect(memory.getUser('user-1')?.authzVersion).toBe(2);
    expect(memory.getUser('user-2')?.authzVersion).toBe(2);
  });

  it('schedules one message per user, carrying the revision the write committed', async () => {
    const schedule = jest.fn(async () => ({ id: 'outbox-1', created: true }));

    await scheduleOrganizationalUnitPrincipalInvalidation(
      { schedule } as never,
      createPrisma().prisma as never,
      [
        { userId: 'user-1', authzVersion: 4 },
        { userId: 'user-2', authzVersion: 9 },
      ],
    );

    expect(schedule).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      {
        namespace: 'authz.organizational-unit',
        key: 'user:user-1',
        revision: 4,
      },
    );
    expect(schedule).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      {
        namespace: 'authz.organizational-unit',
        key: 'user:user-2',
        revision: 9,
      },
    );
  });

  it('floors a defensive revision instead of failing a healthy write', async () => {
    const schedule = jest.fn(
      async (_transaction: unknown, _input: unknown) => ({ id: 'outbox-1', created: true }),
    );

    await scheduleOrganizationalUnitPrincipalInvalidation(
      { schedule } as never,
      createPrisma().prisma as never,
      [{ userId: 'user-1', authzVersion: 0 }],
    );

    // `CacheInvalidationService` rejects revision 0; the floor keeps the fence —
    // which is what actually stops the stale grant — from being rolled back.
    expect(schedule.mock.calls[0]?.[1]).toMatchObject({ revision: 1 });
  });

  it('records nothing without an outbox, and the fence still happens', async () => {
    const memory = createPrisma();

    const committed = await bumpOrganizationalUnitPrincipalVersions(
      memory.prisma as never,
      ['user-1'],
    );
    await expect(
      scheduleOrganizationalUnitPrincipalInvalidation(
        undefined,
        memory.prisma as never,
        committed,
      ),
    ).resolves.toBeUndefined();
    await expect(
      scheduleOrganizationalUnitPrincipalInvalidation(
        { schedule: jest.fn() } as never,
        memory.prisma as never,
        [],
      ),
    ).resolves.toBeUndefined();

    expect(memory.getUser('user-1')?.authzVersion).toBe(2);
  });

  it('bumps nobody when there is nobody to fence', async () => {
    const memory = createPrisma();
    await expect(
      bumpOrganizationalUnitPrincipalVersions(memory.prisma as never, []),
    ).resolves.toEqual([]);
    await expect(
      bumpOrganizationalUnitPrincipalVersions(memory.prisma as never, ['  ']),
    ).resolves.toEqual([]);
  });
});
