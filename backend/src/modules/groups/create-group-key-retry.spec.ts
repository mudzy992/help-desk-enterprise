jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));
jest.mock('./record-group-change', () => {
  // W2.38: validate against the real audit policy instead of silencing it.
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

import { auditLogActions } from '../audit-log/audit-log.constants';
import { createGroup, maximumGroupKeyAttempts } from './create-group';
import { recordGroupChange } from './record-group-change';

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

const keyConflict = (key: string) =>
  Object.assign(new Error(`Unique constraint failed on the fields: (\`key\`)`), {
    code: 'P2002',
    meta: { target: ['key'], modelName: 'Group' },
    key,
  });

/**
 * W2.41 fixture: `Group` table whose `create` loses the key race a configurable
 * number of times. Every loss also commits the „winner“ row with the key the
 * caller tried to use — exactly what the other transaction did — so the next
 * `generateGroupKey` pass is the one that has to notice.
 */
function createKeyRacePrisma(losses: number) {
  const rows = new Map<string, GroupRow>();
  let sequence = 0;
  let remainingLosses = losses;
  const createInputs: string[] = [];

  const withSelect = (row: GroupRow) => ({
    ...row,
    organizationalUnit: { ouPath: `/OU-${row.organizationalUnitId}` },
    members: [],
    _count: { members: 0 },
  });

  const insert = (data: Partial<GroupRow>): GroupRow => {
    sequence += 1;
    const row: GroupRow = {
      id: `group-${sequence}`,
      name: data.name ?? `Group ${sequence}`,
      key: data.key ?? `group-${sequence}`,
      organizationalUnitId: data.organizationalUnitId ?? 'ou-1',
      isFallback: data.isFallback ?? false,
      isProblemGroup: data.isProblemGroup ?? false,
      isCabGroup: data.isCabGroup ?? false,
      createdAt: new Date(Date.UTC(2026, 0, sequence)),
      updatedAt: new Date(Date.UTC(2026, 0, sequence)),
    };
    rows.set(row.id, row);
    return row;
  };

  const group = {
    findUnique: jest.fn(async ({ where }: { where: { id?: string; key?: string } }) => {
      if (where.key !== undefined) {
        return [...rows.values()].find((row) => row.key === where.key) ?? null;
      }
      const row = rows.get(String(where.id));
      return row === undefined ? null : withSelect(row);
    }),
    findMany: jest.fn(async () => [...rows.values()].map((row) => ({ ...row }))),
    count: jest.fn(async () => rows.size),
    create: jest.fn(async ({ data }: { data: Partial<GroupRow> }) => {
      createInputs.push(String(data.key));
      if (remainingLosses > 0) {
        remainingLosses -= 1;
        // The other request committed its row with this key first.
        insert({ ...data });
        throw keyConflict(String(data.key));
      }
      return withSelect(insert(data));
    }),
  };

  const client = {
    group,
    organizationalUnit: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        ouPath: `/OU-${where.id}`,
      })),
    },
    $executeRaw: jest.fn(async () => 0),
  };

  const prisma = {
    ...client,
    $transaction: jest.fn(async (callback: (inner: unknown) => Promise<unknown>) => callback(client)),
  };

  return { prisma, rows, createInputs };
}

const auditContext = { actorUserId: 'admin-1', requestId: 'req-1' };

describe('createGroup key race (W2.41 / BA-groups-06)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('retries with a freshly generated key instead of failing on a lost race', async () => {
    const fixture = createKeyRacePrisma(1);

    const created = await createGroup(
      fixture.prisma as never,
      { name: 'IT Support', organizationalUnitId: 'ou-1' },
      auditContext,
    );

    // The first attempt lost `it-support`, so the retry had to see the winner and
    // move on to `-2`; the operation still ended as a success, not as a 500.
    expect(fixture.createInputs).toEqual(['it-support', 'it-support-2']);
    expect(created.key).toBe('it-support-2');
    expect([...fixture.rows.values()].map((row) => row.key).sort()).toEqual([
      'it-support',
      'it-support-2',
    ]);
  });

  it('writes exactly one creation audit, for the group that was actually committed', async () => {
    const fixture = createKeyRacePrisma(1);
    const created = await createGroup(
      fixture.prisma as never,
      { name: 'IT Support', organizationalUnitId: 'ou-1' },
      auditContext,
    );

    const createdAudits = jest
      .mocked(recordGroupChange)
      .mock.calls.filter(([, entry]) => entry.action === auditLogActions.groupCreated);
    expect(createdAudits).toHaveLength(1);
    expect(createdAudits[0][1]).toMatchObject({ entityId: created.id });
  });

  it('gives up after the bounded number of attempts and lets the caller map a stable 409', async () => {
    const fixture = createKeyRacePrisma(maximumGroupKeyAttempts);

    const error = await createGroup(
      fixture.prisma as never,
      { name: 'IT Support', organizationalUnitId: 'ou-1' },
      auditContext,
    ).catch((caught: unknown) => caught);

    expect(fixture.createInputs).toEqual(['it-support', 'it-support-2', 'it-support-3']);
    expect((error as { code?: string }).code).toBe('P2002');
  });

  it('does not retry a different failure, so a real bug is not retried into a 409', async () => {
    const fixture = createKeyRacePrisma(0);
    fixture.prisma.group.create.mockRejectedValueOnce(
      Object.assign(new Error('null value in column "name"'), { code: 'P2011' }),
    );

    const error = await createGroup(
      fixture.prisma as never,
      { name: 'IT Support', organizationalUnitId: 'ou-1' },
      auditContext,
    ).catch((caught: unknown) => caught);

    // One attempt, one transaction: a non-unique failure is not retried.
    expect(fixture.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect((error as { code?: string }).code).toBe('P2011');
  });
});
