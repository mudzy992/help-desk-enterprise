jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));
jest.mock('./record-group-change', () => {
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordGroupChange: jest.fn(
      createAuditWriterDouble(
        'recordGroupChange',
        jest.requireActual('./record-group-change').recordGroupChange,
      ).run,
    ),
  };
});

import { GroupsError } from './groups.error';
import { recordGroupChange } from './record-group-change';
import { updateGroup } from './update-group';

type GroupRow = {
  id: string;
  name: string;
  key: string;
  organizationalUnitId: string;
  isFallback: boolean;
  isProblemGroup: boolean;
  isCabGroup: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * W2.62 (`BA-groups-10`) fixture: one group and the writes the update path can
 * make. `$transaction` and `group.update` are spies on purpose — the finding is
 * that an identical PATCH *did* both, so the proof has to be that it now does
 * neither.
 */
function createPrisma(overrides: Partial<GroupRow> = {}) {
  const row: GroupRow = {
    id: 'group-a',
    name: 'IT Support',
    key: 'it-support',
    organizationalUnitId: 'ou-1',
    isFallback: false,
    isProblemGroup: false,
    isCabGroup: false,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  };
  const withSelect = (current: GroupRow) => ({
    ...current,
    organizationalUnit: { ouPath: '/A' },
    members: [],
    _count: { members: 0 },
  });
  const group = {
    findUnique: jest.fn(async () => withSelect(row)),
    findMany: jest.fn(async () => []),
    count: jest.fn(async () => 1),
    update: jest.fn(async ({ data }: { data: Partial<GroupRow> }) => {
      Object.assign(row, data, { updatedAt: new Date('2026-02-01T00:00:00.000Z') });
      return withSelect(row);
    }),
  };
  const client = {
    group,
    problem: { count: jest.fn(async () => 0) },
    problemHandoff: { count: jest.fn(async () => 0) },
    changeRequest: { count: jest.fn(async () => 0) },
    $executeRaw: jest.fn(async () => 0),
  };
  const prisma = {
    ...client,
    $transaction: jest.fn(async (callback: (inner: unknown) => Promise<unknown>) =>
      callback(client),
    ),
  };
  return { prisma, row, group };
}

const auditContext = { actorUserId: 'admin-1', requestId: 'req-noop' };

describe('updateGroup — identical PATCH writes nothing (W2.62)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('does not open a transaction, update the row or write an audit entry', async () => {
    const { prisma, row } = createPrisma();
    const updatedAtBefore = row.updatedAt;

    const outcome = await updateGroup(
      prisma as never,
      'group-a',
      { name: 'IT Support', isFallback: false, isProblemGroup: false, isCabGroup: false },
      auditContext,
    );

    expect(outcome.changed).toBe(false);
    expect(outcome.row.updatedAt).toBe(updatedAtBefore.toISOString());
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.group.update).not.toHaveBeenCalled();
    expect(recordGroupChange).not.toHaveBeenCalled();
    // The answer is the record that was already read, not a second read.
    expect(prisma.group.findUnique).toHaveBeenCalledTimes(1);
  });

  it('treats a partial body that matches the stored group as a no-op', async () => {
    const { prisma } = createPrisma();

    const outcome = await updateGroup(prisma as never, 'group-a', { name: 'IT Support' }, auditContext);

    expect(outcome.changed).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(recordGroupChange).not.toHaveBeenCalled();
  });

  it('compares the stored representation, so surrounding whitespace is not a change', async () => {
    const { prisma } = createPrisma();

    const outcome = await updateGroup(
      prisma as never,
      'group-a',
      { name: '  IT Support  ' },
      auditContext,
    );

    expect(outcome.changed).toBe(false);
    expect(prisma.group.update).not.toHaveBeenCalled();
  });

  it('still validates before deciding the body changed nothing', async () => {
    const { prisma } = createPrisma();

    // An empty name is invalid even though it would trim to "no change".
    await expect(
      updateGroup(prisma as never, 'group-a', { name: '   ' }, auditContext),
    ).rejects.toMatchObject({ code: 'INVALID_NAME' });
    expect(prisma.group.update).not.toHaveBeenCalled();
  });

  it('reports `changed: true` and writes exactly one audit entry when a field differs', async () => {
    const { prisma } = createPrisma();

    const outcome = await updateGroup(
      prisma as never,
      'group-a',
      { name: 'IT Service Desk' },
      auditContext,
    );

    expect(outcome.changed).toBe(true);
    expect(outcome.row.name).toBe('IT Service Desk');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(recordGroupChange).toHaveBeenCalledTimes(1);
    expect(recordGroupChange).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entityId: 'group-a',
        metadata: { before: { name: 'IT Support' }, after: { name: 'IT Service Desk' } },
      }),
    );
  });

  it('keeps a real flag change on the write path', async () => {
    const { prisma } = createPrisma();

    const outcome = await updateGroup(
      prisma as never,
      'group-a',
      { isCabGroup: true },
      auditContext,
    );

    expect(outcome.changed).toBe(true);
    expect(outcome.row.isCabGroup).toBe(true);
    expect(recordGroupChange).toHaveBeenCalledTimes(1);
  });

  it('refuses a group that does not exist instead of answering "nothing changed"', async () => {
    const { prisma, group } = createPrisma();
    group.findUnique.mockResolvedValueOnce(null as never);

    await expect(
      updateGroup(prisma as never, 'missing', { name: 'Whatever' }, auditContext),
    ).rejects.toBeInstanceOf(GroupsError);
  });
});
