import {
  assessChangeLogStorage,
  readChangeLogStorageBudget,
  readChangeLogStorageReport,
  type ChangeLogStorageReport,
} from './change-log-storage-report';

/*
  W3.76 (`BA-clog-12`): the log had no size budget and no measurement, so growth
  was discovered by the disk. The report measures what the database stores (bytes
  of the JSON, not rows) and compares it to a budget the operator set — a product
  default in code would be a number nobody chose.
*/

const report: ChangeLogStorageReport = {
  rows: 1000,
  bytes: 5_000_000,
  sealedRows: 20,
  largestDiffBytes: 90_000,
  byEntityType: [{ entityType: 'ticket', rows: 1000, bytes: 5_000_000, sealedRows: 20 }],
};

describe('change log storage budget (W3.76)', () => {
  it('is inside the budget when neither limit is exceeded', () => {
    expect(assessChangeLogStorage(report, { maximumRows: 2000, maximumBytes: 6_000_000 })).toEqual({
      withinBudget: true,
      exceeded: [],
    });
  });

  it('names every limit that was exceeded, in the operator`s units', () => {
    const assessment = assessChangeLogStorage(report, {
      maximumRows: 500,
      maximumBytes: 1_000_000,
    });
    expect(assessment.withinBudget).toBe(false);
    expect(assessment.exceeded).toEqual([
      'rows 1000 > 500',
      'bytes 5000000 > 1000000',
    ]);
  });

  it('treats an unset limit as "no opinion", not as zero', () => {
    expect(assessChangeLogStorage(report, {})).toEqual({ withinBudget: true, exceeded: [] });
  });

  it('reads the budget from the environment and ignores values it cannot trust', () => {
    expect(
      readChangeLogStorageBudget({
        CHANGE_LOG_STORAGE_MAX_ROWS: '1000',
        CHANGE_LOG_STORAGE_MAX_BYTES: '2048',
      }),
    ).toEqual({ maximumRows: 1000, maximumBytes: 2048 });
    expect(
      readChangeLogStorageBudget({
        CHANGE_LOG_STORAGE_MAX_ROWS: 'many',
        CHANGE_LOG_STORAGE_MAX_BYTES: '-1',
      }),
    ).toEqual({});
    expect(readChangeLogStorageBudget({})).toEqual({});
  });
});

describe('change log storage report (W3.76)', () => {
  it('reads row and byte totals from the database, never the diffs themselves', async () => {
    const statements: string[] = [];
    const client = {
      changeLog: {
        count: async () => 0,
        groupBy: async () => [],
      },
      $queryRaw: async (strings: TemplateStringsArray) => {
        statements.push(strings.join('?'));
        return statements.length === 1
          ? [{ entityType: 'ticket', rows: 3, bytes: 4096n, sealedRows: 1 }]
          : [{ largestDiffBytes: 2048, bytes: 4096n, rows: 3, sealedRows: 1 }];
      },
    };
    const result = await readChangeLogStorageReport(client);

    expect(result).toEqual({
      rows: 3,
      bytes: 4096,
      sealedRows: 1,
      largestDiffBytes: 2048,
      byEntityType: [{ entityType: 'ticket', rows: 3, bytes: 4096, sealedRows: 1 }],
    });
    // `pg_column_size` is the stored size; `COUNT(*)` alone hides a 1 MB diff.
    expect(statements[0]).toContain('pg_column_size');
    expect(statements[0]).toContain('sealedAt');
  });

  it('reports zeros for an empty log instead of failing on a missing aggregate row', async () => {
    const client = {
      changeLog: { count: async () => 0, groupBy: async () => [] },
      $queryRaw: async () => [],
    };
    expect(await readChangeLogStorageReport(client)).toEqual({
      rows: 0,
      bytes: 0,
      sealedRows: 0,
      largestDiffBytes: 0,
      byEntityType: [],
    });
  });
});
