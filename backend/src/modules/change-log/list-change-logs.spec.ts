import { listChangeLogPage } from './list-change-logs';
import { changeLogActorErasedLabel } from './change-log.constants';

/*
  W3.73 (`BA-clog-09`): the read model is where the old defect was visible to a
  person — a renamed account changed what the history "said", and a deleted one
  turned into "unknown". These rows go through the same mapping the routing, SLA
  and ticket-history views use, so the guarantee is tested where it is consumed.
*/

function prismaDouble(
  rows: readonly {
    id: string;
    actorUserId: string | null;
    actorType: string | null;
    actorSubject: string | null;
    actorLabel: string | null;
    liveName: string | null;
  }[],
) {
  return {
    changeLog: {
      count: async () => rows.length,
      findMany: async () =>
        rows.map((row) => ({
          id: row.id,
          entityType: 'setting',
          entityId: 'private.auth.mode',
          reason: 'mode changed',
          diff: {
            action: 'update',
            resourceType: 'setting',
            resourceId: 'private.auth.mode',
            before: { value: 'local' },
            after: { value: 'entra_ad' },
            changes: [],
          },
          createdAt: new Date('2026-12-22T09:00:00.000Z'),
          actorUserId: row.actorUserId,
          actorType: row.actorType,
          actorSubject: row.actorSubject,
          actorLabel: row.actorLabel,
          actor: row.liveName === null ? null : { displayName: row.liveName },
        })),
    },
  };
}

describe('listChangeLogs actor description (W3.73)', () => {
  it('shows the name captured at write time, not the current one', async () => {
    const prisma = prismaDouble([
      {
        id: 'row-1',
        actorUserId: 'user-1',
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: 'Amra Hodžić',
        liveName: 'Amra H. (prezime promijenjeno)',
      },
    ]);

    const { items } = await listChangeLogPage(prisma as never, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      take: 10,
    });
    const entry = items[0];

    expect(entry).toMatchObject({
      actorDisplayName: 'Amra Hodžić',
      actorType: 'user',
      actorSubject: 'user-1',
      actorDeleted: false,
      actorLabelErased: false,
    });
  });

  it('still names the actor after the account is gone', async () => {
    const prisma = prismaDouble([
      {
        id: 'row-1',
        actorUserId: null,
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: 'Amra Hodžić',
        liveName: null,
      },
    ]);

    const { items } = await listChangeLogPage(prisma as never, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      take: 10,
    });
    const entry = items[0];

    // The FK is null because `onDelete: SetNull` did its job; the row did not.
    expect(entry).toMatchObject({
      actorUserId: null,
      actorDisplayName: 'Amra Hodžić',
      actorSubject: 'user-1',
      actorDeleted: true,
    });
  });

  it('marks an erased label without losing the actor', async () => {
    const prisma = prismaDouble([
      {
        id: 'row-1',
        actorUserId: 'user-1',
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: changeLogActorErasedLabel,
        liveName: null,
      },
    ]);

    const { items } = await listChangeLogPage(prisma as never, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      take: 10,
    });
    const entry = items[0];

    expect(entry).toMatchObject({
      actorDisplayName: changeLogActorErasedLabel,
      actorSubject: 'user-1',
      actorLabelErased: true,
    });
  });

  it('says "system" for a row with no human actor', async () => {
    const prisma = prismaDouble([
      {
        id: 'row-1',
        actorUserId: null,
        actorType: 'system',
        actorSubject: null,
        actorLabel: null,
        liveName: null,
      },
    ]);

    const { items } = await listChangeLogPage(prisma as never, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      take: 10,
    });
    const entry = items[0];

    expect(entry).toMatchObject({ actorType: 'system', actorDisplayName: null, actorDeleted: false });
  });

  it('does not claim a capture for a row older than the snapshot', async () => {
    const prisma = prismaDouble([
      {
        id: 'row-1',
        actorUserId: 'user-1',
        actorType: null,
        actorSubject: null,
        actorLabel: null,
        liveName: 'Amra Hodžić',
      },
    ]);

    const { items } = await listChangeLogPage(prisma as never, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      take: 10,
    });
    const entry = items[0];

    expect(entry).toMatchObject({
      actorType: 'unknown',
      actorDisplayName: 'Amra Hodžić',
      actorSubject: 'user-1',
      actorDeleted: false,
    });
  });
});

/*
  W3.78 (`BA-clog-14`): the read model says where a row sits in the order and which
  request wrote it. The sequence is a string on purpose — a `BIGINT` past 2^53 would
  lose precision as a JSON number, and a rounded order is an order that ties.
*/
describe('listChangeLogs correlation (W3.78)', () => {
  function correlatedDouble(row: {
    readonly sequence: bigint | null;
    readonly requestId: string | null;
    readonly causationId: string | null;
  }) {
    return {
      changeLog: {
        count: async () => 1,
        findMany: async () => [
          {
            id: 'row-1',
            entityType: 'setting',
            entityId: 'private.auth.mode',
            reason: 'mode changed',
            diff: {
              action: 'update',
              resourceType: 'setting',
              resourceId: 'private.auth.mode',
              before: { value: 'local' },
              after: { value: 'entra_ad' },
              changes: [],
            },
            createdAt: new Date('2026-12-30T09:00:00.000Z'),
            actorUserId: 'user-1',
            actorType: 'user',
            actorSubject: 'user-1',
            actorLabel: 'Amra Hodžić',
            actor: { displayName: 'Amra Hodžić' },
            sequence: row.sequence,
            requestId: row.requestId,
            causationId: row.causationId,
          },
        ],
      },
    };
  }

  it('reports the sequence as a decimal string, without losing precision', async () => {
    const beyondSafeInteger = 9007199254740993n;
    const { items } = await listChangeLogPage(
      correlatedDouble({
        sequence: beyondSafeInteger,
        requestId: 'req-1',
        causationId: 'change-7',
      }) as never,
      { entityType: 'setting', entityId: 'private.auth.mode', take: 10 },
    );

    expect(items[0]?.sequence).toBe('9007199254740993');
    expect(items[0]?.requestId).toBe('req-1');
    expect(items[0]?.causationId).toBe('change-7');
  });

  it('says null for a row written before the sequence existed', async () => {
    const { items } = await listChangeLogPage(
      correlatedDouble({ sequence: null, requestId: null, causationId: null }) as never,
      { entityType: 'setting', entityId: 'private.auth.mode', take: 10 },
    );

    expect(items[0]?.sequence).toBeNull();
    expect(items[0]?.requestId).toBeNull();
    expect(items[0]?.causationId).toBeNull();
  });
});
