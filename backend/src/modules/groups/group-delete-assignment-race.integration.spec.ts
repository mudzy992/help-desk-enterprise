import { PrismaPg } from '@prisma/adapter-pg';
import { NotFoundException } from '@nestjs/common';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { mapTicketError } from '../tickets/map-ticket-error';
import { deleteGroup } from './delete-group';
import { GroupsError } from './groups.error';

/**
 * W2.42 (`BA-groups-07`) — „parallel assign/delete završava ili validnim
 * assignmentom i odbijenim deleteom ili deleteom i odbijenim assignmentom, nikad
 * tihim set-nullom.“
 *
 * `Ticket.assignedGroupId` je `SetNull`, pa je brojanje aktivnih tiketa bilo
 * read-before-write. Brisanje sada zaključava red grupe (`SELECT … FOR UPDATE`), a
 * PostgreSQL pri svakom FK upisu djeteta uzima `FOR KEY SHARE` na tom istom redu.
 * Ovaj spek pušta oba smjera na stvarnoj bazi i tvrdi da nijedan ne završi tiho:
 *
 *   1. assignment je već upisao tiket (drži `KEY SHARE`) → brisanje **čeka**, pa
 *      poslije lock-a vidi tiket i odbija se sa `HAS_DEPENDENCIES`;
 *   2. brisanje drži red i obriše ga → assignment **čeka**, pa pada na FK provjeri
 *      (`P2003`), što `mapTicketError` pretvara u `404 HANDLER_GROUP_NOT_FOUND`.
 */
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeIfDatabase('group delete vs ticket assignment (integration)', () => {
  jest.setTimeout(180_000);
  let prisma: PrismaClient | undefined;
  let assigner: PrismaClient | undefined;
  let organizationalUnitId = '';
  let serviceId = '';
  let requesterId = '';
  const groupIds: string[] = [];
  const ticketIds: string[] = [];
  const suffix = `${process.pid}-${Date.now()}`;
  let ticketSequence = 0;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    assigner = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const unit = await database().organizationalUnit.create({
      data: {
        name: `IT delete race ${suffix}`,
        type: 'SECTOR',
        distinguishedName: `OU=it-delete-race-${suffix},DC=e2e,DC=test`,
        ouPath: `/it-delete-race-${suffix}`,
      },
      select: { id: true },
    });
    organizationalUnitId = unit.id;
    const category = await database().serviceCategory.create({
      data: { name: `Delete race category ${suffix}`, slug: `delete-race-cat-${suffix}` },
      select: { id: true },
    });
    const service = await database().service.create({
      data: {
        name: `Delete race service ${suffix}`,
        slug: `delete-race-svc-${suffix}`,
        categoryId: category.id,
        lifecycle: 'ACTIVE',
      },
      select: { id: true },
    });
    serviceId = service.id;
    const requester = await database().user.create({
      data: { email: `delete-race-${suffix}@example.invalid`, displayName: 'Delete race requester' },
      select: { id: true },
    });
    requesterId = requester.id;
  });

  afterAll(async () => {
    const db = prisma;
    if (db === undefined) return;
    if (ticketIds.length > 0) await db.ticket.deleteMany({ where: { id: { in: ticketIds } } });
    if (groupIds.length > 0) await db.group.deleteMany({ where: { id: { in: groupIds } } });
    if (serviceId !== '') {
      await db.service.delete({ where: { id: serviceId } }).catch(() => undefined);
    }
    if (organizationalUnitId !== '') {
      await db.organizationalUnit.delete({ where: { id: organizationalUnitId } }).catch(() => undefined);
    }
    if (requesterId !== '') {
      await db.user.delete({ where: { id: requesterId } }).catch(() => undefined);
    }
    await db.$disconnect();
    await assigner?.$disconnect();
  });

  function database(): PrismaClient {
    if (prisma === undefined) throw new Error('integration Prisma client was not initialized');
    return prisma;
  }

  function secondClient(): PrismaClient {
    if (assigner === undefined) throw new Error('integration second client was not initialized');
    return assigner;
  }

  async function newGroup(label: string): Promise<string> {
    const group = await database().group.create({
      data: { name: `Delete race ${label} ${suffix}`, key: `delete-race-${label}-${suffix}`, organizationalUnitId },
      select: { id: true },
    });
    groupIds.push(group.id);
    return group.id;
  }

  function ticketData(groupId: string) {
    ticketSequence += 1;
    return {
      ticketNumber: `DR-${suffix}-${ticketSequence}`,
      title: `Delete race ${ticketSequence}`,
      description: 'Assigned while the group was being deleted.',
      priority: 'MEDIUM' as const,
      impact: 'MEDIUM' as const,
      urgency: 'MEDIUM' as const,
      status: 'PENDING' as const,
      originUnitId: organizationalUnitId,
      serviceId,
      requesterId,
      assignedGroupId: groupId,
    };
  }

  it('refuses the delete when an assignment commits while the delete waits for the lock', async () => {
    const groupId = await newGroup('waits');

    const inserted = deferred();
    const release = deferred();
    const assignment = secondClient().$transaction(
      async (transaction) => {
        const ticket = await transaction.ticket.create({
          data: ticketData(groupId),
          select: { id: true },
        });
        inserted.resolve();
        // Hold the FK's `FOR KEY SHARE` on the group row, exactly like an open
        // assignment transaction that has not committed yet.
        await release.promise;
        return ticket.id;
      },
      { maxWait: 20_000, timeout: 60_000 },
    );

    await inserted.promise;
    const deletion = deleteGroup(database() as unknown as PrismaService, groupId).then(
      () => null,
      (error: unknown) => error,
    );
    // The delete is now blocked on `FOR UPDATE`; let it stand in the queue.
    await sleep(500);
    release.resolve();

    const [ticketId, error] = await Promise.all([assignment, deletion]);
    ticketIds.push(ticketId);

    expect(error).toBeInstanceOf(GroupsError);
    expect((error as GroupsError).code).toBe('HAS_DEPENDENCIES');
    expect((error as GroupsError).blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'activeTickets', count: 1 })]),
    );

    // Nothing was detached: the group is still there and the ticket still points at it.
    expect(await database().group.count({ where: { id: groupId } })).toBe(1);
    const ticket = await database().ticket.findUniqueOrThrow({
      where: { id: ticketId },
      select: { assignedGroupId: true },
    });
    expect(ticket.assignedGroupId).toBe(groupId);
  });

  it('refuses the assignment when the delete commits while the assignment waits', async () => {
    const groupId = await newGroup('wins');

    const locked = deferred();
    const release = deferred();
    const deletion = secondClient().$transaction(
      async (transaction) => {
        // The same statement `lockGroupForDelete` issues.
        await transaction.$queryRaw`SELECT "id" FROM "Group" WHERE "id" = ${groupId} FOR UPDATE`;
        locked.resolve();
        await release.promise;
        await transaction.$executeRaw`DELETE FROM "Group" WHERE "id" = ${groupId}`;
      },
      { maxWait: 20_000, timeout: 60_000 },
    );

    await locked.promise;
    const assignment = database()
      .ticket.create({ data: ticketData(groupId), select: { id: true } })
      .then(
        (ticket) => ticket.id,
        (error: unknown) => error,
      );
    // The insert is blocked on the group row; commit the delete underneath it.
    await sleep(500);
    release.resolve();
    await deletion;

    const outcome = await assignment;
    if (typeof outcome === 'string') {
      ticketIds.push(outcome);
    }
    expect(typeof outcome).toBe('object');
    expect((outcome as { code?: string }).code).toBe('P2003');

    // The raw FK error becomes a domain 404, not a 409 that talks about deleting.
    const mapped = mapTicketError(outcome);
    expect(mapped).toBeInstanceOf(NotFoundException);
    expect(mapped.getResponse()).toMatchObject({ code: 'HANDLER_GROUP_NOT_FOUND' });

    expect(await database().group.count({ where: { id: groupId } })).toBe(0);
    expect(await database().ticket.count({ where: { assignedGroupId: groupId } })).toBe(0);
  });
});
