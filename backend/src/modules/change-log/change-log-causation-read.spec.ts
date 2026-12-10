import { changeLogEntityTypes } from './change-log.constants';
import { listChangeLogPage } from './list-change-logs';

/*
  W3.58 (`BA-settings-08`): the writer now gives every dependency reset its own
  entry, and that entry names two things — the row that caused it (`causationId`)
  and the operation it belongs to (`after.batchId`). The reader is what makes those
  usable in an incident: a query by the reset key must come back saying *who*
  turned it off, *why*, under *which request* and *which batch*, without the caller
  having to know that a second query is needed at all.
*/

type Row = {
  readonly id: string;
  readonly entityId: string;
  readonly entityType?: string;
  readonly reason?: string;
  readonly diff?: unknown;
  readonly requestId?: string | null;
  readonly causationId?: string | null;
  readonly createdAt?: Date;
};

function prismaDouble(page: readonly Row[], causes: readonly Row[]) {
  const calls: Array<{ readonly where: unknown }> = [];
  return {
    calls,
    changeLog: {
      count: async () => page.length,
      findMany: async (args: { readonly where?: { readonly id?: { readonly in?: readonly string[] } } }) => {
        calls.push({ where: args.where });
        const ids = args.where?.id?.in;
        if (ids === undefined) {
          return page.map((row) => ({
            createdAt: new Date('2027-01-27T10:00:00.000Z'),
            actorUserId: null,
            actorType: null,
            actorSubject: null,
            actorLabel: null,
            actor: null,
            entityType: changeLogEntityTypes.setting,
            reason: 'dependency reset',
            diff: { action: 'update', resourceType: 'setting', resourceId: row.entityId, before: {}, after: {}, changes: [] },
            ...row,
          }));
        }
        return causes
          .filter((row) => ids.includes(row.id))
          .map((row) => ({ id: row.id, entityId: row.entityId, diff: row.diff }));
      },
    },
  };
}

const parentRow: Row = {
  id: 'row-parent',
  entityId: 'private.edgeExtension.enabled',
  diff: {
    action: 'update',
    resourceType: 'setting',
    resourceId: 'private.edgeExtension.enabled',
    before: {},
    after: { batchId: 'settings-batch:abc' },
    changes: [],
  },
};

const childRow: Row = {
  id: 'row-child',
  entityId: 'private.edgeExtension.ws.enabled',
  requestId: 'req-42',
  causationId: 'row-parent',
  diff: {
    action: 'update',
    resourceType: 'setting',
    resourceId: 'private.edgeExtension.ws.enabled',
    before: { value: true },
    after: { value: false, causedBy: 'private.edgeExtension.enabled', batchId: 'settings-batch:abc' },
    changes: [{ op: 'replace', path: '/value' }],
  },
};

describe('change log causation read (W3.58, BA-settings-08)', () => {
  it('answers a query by the reset key with its cause and its batch', async () => {
    const prisma = prismaDouble([childRow], [parentRow]);
    const page = await listChangeLogPage(prisma as never, {
      entityType: changeLogEntityTypes.setting,
      entityId: childRow.entityId,
      take: 10,
    });
    const entry = page.items[0]!;
    expect(entry).toMatchObject({
      entityId: 'private.edgeExtension.ws.enabled',
      requestId: 'req-42',
      causationId: 'row-parent',
      // The key whose switch-off did this — resolved from the causing row, so the
      // reader does not have to know the parent's id to understand the entry.
      causedBy: 'private.edgeExtension.enabled',
      batchId: 'settings-batch:abc',
    });
    // Two reads for the page: the rows, and one batched lookup of their causes.
    expect(prisma.calls).toHaveLength(2);
    expect(prisma.calls[1]?.where).toEqual({ id: { in: ['row-parent'] } });
  });

  it('keeps `causedBy`/`batchId` null for a row that has no cause', async () => {
    const plain: Row = {
      id: 'row-plain',
      entityId: 'public.branding.organizationName',
      requestId: 'req-7',
      diff: {
        action: 'update',
        resourceType: 'setting',
        resourceId: 'public.branding.organizationName',
        before: { value: 'a' },
        after: { value: 'b' },
        changes: [{ op: 'replace', path: '/value' }],
      },
    };
    const prisma = prismaDouble([plain], []);
    const page = await listChangeLogPage(prisma as never, {
      entityType: changeLogEntityTypes.setting,
      entityId: plain.entityId,
      take: 10,
    });
    expect(page.items[0]).toMatchObject({ causedBy: null, batchId: null, requestId: 'req-7' });
    // No row named a cause, so nothing extra was read.
    expect(prisma.calls).toHaveLength(1);
  });

  it('does not invent a cause when the causing row is gone', async () => {
    const prisma = prismaDouble([childRow], []);
    const page = await listChangeLogPage(prisma as never, {
      entityType: changeLogEntityTypes.setting,
      entityId: childRow.entityId,
      take: 10,
    });
    // The id is still there — it is a fact the row recorded. The *subject* is not
    // guessed, even though the child's own diff happens to name it.
    expect(page.items[0]).toMatchObject({ causationId: 'row-parent', causedBy: null });
    expect(page.items[0]?.batchId).toBe('settings-batch:abc');
  });
});
