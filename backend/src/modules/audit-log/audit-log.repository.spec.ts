import { AuditLogRepository } from './audit-log.repository';
import { auditLogSupportBundleSnapshotLimits } from './audit-log.constants';
import type { AuditLogSupportBundleSnapshotQuery } from './audit-log.support-bundle-snapshot.types';

/*
  Paket 5.4.0-f follow-up: the audit list showed the raw `actorUserId`. The
  display name is resolved in the repository with **one** query for the whole
  page — a 50-row page must not become 50 lookups, and an id with no user
  (deleted account, pseudonymous actor) simply maps to nothing.
*/
describe('AuditLogRepository.listActorDisplayNames', () => {
  function createRepository(users: readonly { id: string; displayName: string }[] = []) {
    const findMany = jest.fn().mockResolvedValue(users);
    const repository = new AuditLogRepository({ user: { findMany } } as never);
    return { repository, findMany };
  }

  it('resolves a whole page with one query and strips duplicate ids', async () => {
    const { repository, findMany } = createRepository([
      { id: 'user-1', displayName: 'Amra Hodžić' },
    ]);

    const names = await repository.listActorDisplayNames(['user-1', 'user-1', 'user-2']);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['user-1', 'user-1', 'user-2'] } },
      select: { id: true, displayName: true },
    });
    expect(names.get('user-1')).toBe('Amra Hodžić');
    expect(names.has('user-2')).toBe(false);
  });

  it('never touches the database without ids', async () => {
    const { repository, findMany } = createRepository();
    await expect(repository.listActorDisplayNames([])).resolves.toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it('enforces the requested hard cap for an in-memory support snapshot', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const repository = new AuditLogRepository({ auditLog: { findMany } } as never);
    await expect(repository.listRecentChainSnapshot(5_000)).resolves.toEqual([]);
    expect(findMany).toHaveBeenCalledWith({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 5_000,
    });
  });
});

describe('AuditLogRepository support-bundle snapshot bounds and filters (W9.20)', () => {
  const from = new Date('2026-10-01T00:00:00.000Z');
  const until = new Date('2026-10-30T00:00:00.000Z');

  function preflightClient(result: readonly Record<string, unknown>[] = []) {
    const queryRaw = jest.fn().mockResolvedValue(result);
    return { client: { $queryRaw: queryRaw } as never, queryRaw };
  }

  it('preflights all-unit selection with a maximumRecords-plus-one database cap', async () => {
    const repository = new AuditLogRepository({} as never);
    const { client, queryRaw } = preflightClient([
      { recordCount: 1_001, metadataBytes: 12n, largestRecordMetadataBytes: 12 },
    ]);
    const filter: AuditLogSupportBundleSnapshotQuery = {
      from,
      until,
      organizationalUnitIds: null,
      includeGlobalRecords: true,
    };

    await expect(
      repository.findSupportBundleSnapshotPreflight({ filter, client }),
    ).resolves.toEqual({
      recordCount: 1_001,
      metadataBytes: 12,
      largestRecordMetadataBytes: 12,
    });
    const sql = (queryRaw.mock.calls[0]?.[0] as TemplateStringsArray).join('?');
    expect(sql).toContain('"createdAt" >= ?');
    expect(sql).toContain('"createdAt" < ?');
    expect(sql).toContain('LIMIT ?');
    expect(sql).not.toContain('"organizationalUnitId"');
    expect(queryRaw).toHaveBeenCalledWith(
      expect.anything(),
      from,
      until,
      auditLogSupportBundleSnapshotLimits.maximumRecords + 1,
    );
  });

  it.each([
    [true, true],
    [false, false],
  ])('preflights selected OU descendants and global inclusion=%s', async (includeGlobalRecords) => {
    const repository = new AuditLogRepository({} as never);
    const organizationalUnitIds = ['north', 'north-child'];
    const { client, queryRaw } = preflightClient([
      { recordCount: 2, metadataBytes: 20n, largestRecordMetadataBytes: 12 },
    ]);
    const filter: AuditLogSupportBundleSnapshotQuery = {
      from,
      until,
      organizationalUnitIds,
      includeGlobalRecords,
    };

    await expect(
      repository.findSupportBundleSnapshotPreflight({ filter, client }),
    ).resolves.toMatchObject({ recordCount: 2, metadataBytes: 20 });
    const sql = (queryRaw.mock.calls[0]?.[0] as TemplateStringsArray).join('?');
    expect(sql).toContain('"organizationalUnitId" = ANY(?::text[])');
    expect(sql.includes('"organizationalUnitId" IS NULL')).toBe(includeGlobalRecords);
    expect(queryRaw).toHaveBeenCalledWith(
      expect.anything(),
      from,
      until,
      organizationalUnitIds,
      auditLogSupportBundleSnapshotLimits.maximumRecords + 1,
    );
  });

  it('keysets pages in chronological order and caps caller take at the snapshot page size', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const repository = new AuditLogRepository({} as never);
    const after = { createdAt: new Date('2026-10-12T10:11:12.000Z'), id: 'audit-cursor' };
    const filter: AuditLogSupportBundleSnapshotQuery = {
      from,
      until,
      organizationalUnitIds: ['north', 'north-child'],
      includeGlobalRecords: true,
    };
    const client = { auditLog: { findMany } } as never;

    await expect(
      repository.listSupportBundleSnapshotPage({
        filter,
        after,
        take: 5_000,
        client,
      }),
    ).resolves.toEqual([]);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { createdAt: { gte: from, lt: until } },
          {
            OR: [
              { organizationalUnitId: { in: ['north', 'north-child'] } },
              { organizationalUnitId: null },
            ],
          },
          {
            OR: [
              { createdAt: { gt: after.createdAt } },
              { createdAt: after.createdAt, id: { gt: after.id } },
            ],
          },
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: auditLogSupportBundleSnapshotLimits.pageSize,
    });
  });
});
