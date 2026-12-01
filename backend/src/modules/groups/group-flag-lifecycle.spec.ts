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

import {
  assertGroupFlagCanBeCleared,
  groupFlagBlockers,
  type GroupFlagCounts,
} from './group-flag-lifecycle';
import { GroupsError } from './groups.error';
import { recordGroupChange } from './record-group-change';
import { updateGroup } from './update-group';
import { flagLockKey } from './with-group-flag-lock';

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

const counts = (overrides: Partial<GroupFlagCounts> = {}): GroupFlagCounts => ({
  openProblems: 0,
  pendingHandoffs: 0,
  openChanges: 0,
  problemGroups: 2,
  cabGroups: 2,
  ...overrides,
});

/**
 * W2.40 fixture: a `Group` table plus the three counters the flag guard reads.
 * The counters are plain numbers because the package is about the **decision**
 * (what counts as "still carries work"), not about Prisma's `count()` — the real
 * filter is asserted in the E2E and in the delete inventory spec, which shares
 * the same terminal-status constants.
 */
function createFlagPrisma(seed: readonly Partial<GroupRow>[]) {
  const rows = new Map<string, GroupRow>();
  let sequence = 0;
  for (const input of seed) {
    sequence += 1;
    const row: GroupRow = {
      id: input.id ?? `group-${sequence}`,
      name: input.name ?? `Group ${sequence}`,
      key: input.key ?? `group-${sequence}`,
      organizationalUnitId: input.organizationalUnitId ?? 'ou-1',
      isFallback: input.isFallback ?? false,
      isProblemGroup: input.isProblemGroup ?? false,
      isCabGroup: input.isCabGroup ?? false,
      createdAt: new Date(Date.UTC(2026, 0, sequence)),
      updatedAt: new Date(Date.UTC(2026, 0, sequence)),
    };
    rows.set(row.id, row);
  }
  const table = {
    openProblems: 0,
    pendingHandoffs: 0,
    openChanges: 0,
  };
  const lockKeys: string[] = [];

  const withSelect = (row: GroupRow) => ({
    ...row,
    organizationalUnit: { ouPath: `/OU-${row.organizationalUnitId}` },
    members: [],
    _count: { members: 0 },
  });

  const group = {
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
      const row = rows.get(where.id);
      return row === undefined ? null : withSelect(row);
    }),
    findMany: jest.fn(async () => [...rows.values()].map((row) => ({ ...row }))),
    count: jest.fn(async ({ where }: { where?: { isProblemGroup?: boolean; isCabGroup?: boolean } } = {}) => {
      if (where?.isProblemGroup !== undefined) {
        return [...rows.values()].filter((row) => row.isProblemGroup === where.isProblemGroup).length;
      }
      if (where?.isCabGroup !== undefined) {
        return [...rows.values()].filter((row) => row.isCabGroup === where.isCabGroup).length;
      }
      return rows.size;
    }),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<GroupRow> }) => {
      const existing = rows.get(where.id);
      if (existing === undefined) throw new Error('record not found');
      const updated = { ...existing, ...data };
      rows.set(updated.id, updated);
      return withSelect(updated);
    }),
  };

  const problem = { count: jest.fn(async () => table.openProblems) };
  const problemHandoff = { count: jest.fn(async () => table.pendingHandoffs) };
  const changeRequest = { count: jest.fn(async () => table.openChanges) };

  const client = {
    group,
    problem,
    problemHandoff,
    changeRequest,
    $executeRaw: jest.fn(async (_query: TemplateStringsArray, ...values: unknown[]) => {
      lockKeys.push(String(values[0]));
      return 0;
    }),
  };

  const prisma = {
    ...client,
    $transaction: jest.fn(async (callback: (inner: unknown) => Promise<unknown>) => callback(client)),
  };

  return { prisma, rows, table, lockKeys, problem, problemHandoff, changeRequest };
}

const auditContext = { actorUserId: 'admin-1', requestId: 'req-1' };

describe('group flag lifecycle — pure decision (W2.40 / BA-groups-05)', () => {
  it('allows clearing the problem flag when the work is gone and another problem group exists', () => {
    expect(groupFlagBlockers('problem', counts())).toEqual([]);
  });

  it('blocks while the group still owns open problems and reports the exact count', () => {
    expect(groupFlagBlockers('problem', counts({ openProblems: 3 }))).toEqual([
      { kind: 'openProblems', count: 3 },
    ]);
  });

  it('blocks while a problem handoff still waits for this group', () => {
    expect(groupFlagBlockers('problem', counts({ pendingHandoffs: 1 }))).toEqual([
      { kind: 'pendingHandoffs', count: 1 },
    ]);
  });

  it('blocks the last problem group, because the module would switch itself off', () => {
    expect(groupFlagBlockers('problem', counts({ problemGroups: 1 }))).toEqual([
      { kind: 'lastProblemGroup', count: 1 },
    ]);
  });

  it('reports the references before the “last group” consequence', () => {
    expect(
      groupFlagBlockers(
        'problem',
        counts({ openProblems: 2, pendingHandoffs: 1, problemGroups: 1 }),
      ),
    ).toEqual([
      { kind: 'openProblems', count: 2 },
      { kind: 'pendingHandoffs', count: 1 },
      { kind: 'lastProblemGroup', count: 1 },
    ]);
  });

  it('allows clearing the CAB flag when another CAB group exists and no change is open', () => {
    expect(groupFlagBlockers('cab', counts())).toEqual([]);
  });

  it('blocks while an open change still uses this group as its CAB', () => {
    expect(groupFlagBlockers('cab', counts({ openChanges: 4 }))).toEqual([
      { kind: 'openChanges', count: 4 },
    ]);
  });

  it('blocks the last CAB group, because the changes module would switch itself off', () => {
    expect(groupFlagBlockers('cab', counts({ cabGroups: 1 }))).toEqual([
      { kind: 'lastCabGroup', count: 1 },
    ]);
  });
});

describe('group flag lifecycle — assertGroupFlagCanBeCleared (W2.40)', () => {
  it('throws FLAG_IN_USE with blockers, the flag and a conflict-shaped error',async () => {
    const fixture = createFlagPrisma([{ id: 'group-a', isProblemGroup: true }]);
    fixture.table.openProblems = 2;

    const error = await assertGroupFlagCanBeCleared(fixture.prisma as never, {
      groupId: 'group-a',
      flag: 'problem',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GroupsError);
    expect((error as GroupsError).code).toBe('FLAG_IN_USE');
    expect((error as GroupsError).blockers).toEqual([
      { kind: 'openProblems', count: 2 },
      { kind: 'lastProblemGroup', count: 1 },
    ]);
    expect((error as GroupsError).details).toEqual({ flag: 'problem' });
  });

  it('reads only the relations the given flag owns', async () => {
    const fixture = createFlagPrisma([{ id: 'group-a', isCabGroup: true }]);
    await assertGroupFlagCanBeCleared(fixture.prisma as never, {
      groupId: 'group-a',
      flag: 'cab',
    }).catch(() => undefined);
    expect(fixture.changeRequest.count).toHaveBeenCalledTimes(1);
    expect(fixture.problem.count).not.toHaveBeenCalled();
    expect(fixture.problemHandoff.count).not.toHaveBeenCalled();
  });
});

describe('group flag lifecycle — updateGroup (W2.40)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('refuses to clear the problem flag while an open problem still points at the group', async () => {
    const fixture = createFlagPrisma([
      { id: 'group-a', name: 'A', key: 'a', isProblemGroup: true },
      { id: 'group-b', name: 'B', key: 'b', isProblemGroup: true },
    ]);
    fixture.table.openProblems = 2;

    const error = await updateGroup(
      fixture.prisma as never,
      'group-a',
      { isProblemGroup: false },
      auditContext,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GroupsError);
    expect((error as GroupsError).code).toBe('FLAG_IN_USE');
    expect((error as GroupsError).blockers).toEqual([{ kind: 'openProblems', count: 2 }]);
    expect(fixture.rows.get('group-a')?.isProblemGroup).toBe(true);
    expect(recordGroupChange).not.toHaveBeenCalled();
    // The check runs under the per-group lock, so two concurrent toggles cannot
    // both observe “another group carries the same flag”.
    expect(fixture.lockKeys).toEqual([flagLockKey('group-a')]);
  });

  it('clears the problem flag and audits the change once the work has moved', async () => {
    const fixture = createFlagPrisma([
      { id: 'group-a', name: 'A', key: 'a', isProblemGroup: true },
      { id: 'group-b', name: 'B', key: 'b', isProblemGroup: true },
    ]);

    const updated = await updateGroup(
      fixture.prisma as never,
      'group-a',
      { isProblemGroup: false },
      auditContext,
    );

    expect(updated.row.isProblemGroup).toBe(false);
    expect(updated.changed).toBe(true);
    expect(fixture.rows.get('group-a')?.isProblemGroup).toBe(false);
    expect(recordGroupChange).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'group.updated',
        entityId: 'group-a',
        metadata: {
          before: { isProblemGroup: true },
          after: { isProblemGroup: false },
        },
      }),
    );
  });

  it('refuses to clear the CAB flag of the only CAB group even when no change is open', async () => {
    const fixture = createFlagPrisma([{ id: 'group-a', name: 'A', key: 'a', isCabGroup: true }]);

    const error = await updateGroup(
      fixture.prisma as never,
      'group-a',
      { isCabGroup: false },
      auditContext,
    ).catch((caught: unknown) => caught);

    expect((error as GroupsError).code).toBe('FLAG_IN_USE');
    expect((error as GroupsError).blockers).toEqual([{ kind: 'lastCabGroup', count: 1 }]);
    expect((error as GroupsError).details).toEqual({ flag: 'cab' });
    expect(fixture.rows.get('group-a')?.isCabGroup).toBe(true);
  });

  it('does not take the flag lock when the request touches neither flag', async () => {
    const fixture = createFlagPrisma([{ id: 'group-a', name: 'A', key: 'a', isProblemGroup: true }]);
    await updateGroup(fixture.prisma as never, 'group-a', { name: 'A2' }, auditContext);
    expect(fixture.lockKeys).toEqual([]);
    expect(fixture.rows.get('group-a')?.name).toBe('A2');
  });

  it('keeps a flag that was already off untouched, even with open records of that kind', async () => {
    const fixture = createFlagPrisma([{ id: 'group-a', name: 'A', key: 'a' }]);
    fixture.table.openProblems = 5;
    const updated = await updateGroup(
      fixture.prisma as never,
      'group-a',
      { isProblemGroup: false, name: 'A3' },
      auditContext,
    );
    expect(updated.row.isProblemGroup).toBe(false);
    expect(updated.changed).toBe(true);
    expect(fixture.lockKeys).toEqual([]);
  });
});
