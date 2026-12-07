import { changeLogErrorCodes, changeLogListLimits } from './change-log.constants';
import { ChangeLogError } from './change-log.error';
import { assertChangeLogListQuery, listChangeLogPage } from './list-change-logs';

/*
  W3.74 (`BA-clog-10`): the read helper is where "load the whole history" was
  possible, because nothing in it said how much it was allowed to answer.

  These tests pin the four things a bounded read needs: a scope (there is no
  "everything" query), a size (a page, with a maximum), a window (dates and
  reasons filtered in SQL), and an order that cannot tie (createdAt, then id).
*/

function prismaDouble(rows: readonly unknown[] = [], total = 0) {
  const calls: { where?: Record<string, unknown>; orderBy?: unknown; take?: number }[] = [];
  const counts: Record<string, unknown>[] = [];
  const client = {
    changeLog: {
      count: async (args: { where: Record<string, unknown> }) => {
        counts.push(args.where);
        return total;
      },
      findMany: async (args: { where: Record<string, unknown>; orderBy: unknown; take: number }) => {
        calls.push(args);
        return rows;
      },
    },
  };
  return { client, calls, counts };
}

/** The error a refused query carries; `code` is what callers branch on. */
function rejectionCode(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof ChangeLogError ? error.code : 'NOT_A_CHANGE_LOG_ERROR';
  }
}

const row = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  entityType: 'ticket',
  entityId: 'ticket-1',
  reason: 'update',
  diff: { action: 'update', resourceType: 'ticket', resourceId: 'ticket-1', changes: [] },
  createdAt: new Date('2026-12-22T09:00:00.000Z'),
  actorUserId: 'user-1',
  actorType: 'user',
  actorSubject: 'user-1',
  actorLabel: 'Amra Hodžić',
  actor: { displayName: 'Amra Hodžić' },
  ...overrides,
});

const pageOf = (overrides: Record<string, unknown> = {}) =>
  ({
    entityType: 'ticket',
    entityId: 'ticket-1',
    take: 10,
    ...overrides,
  }) as never;

describe('change log list query (W3.74)', () => {
  describe('a read must name a scope', () => {
    it('refuses an entity type with no subject and no scope', () => {
      expect(rejectionCode(() => assertChangeLogListQuery(pageOf({ entityId: undefined })))).toBe(
        changeLogErrorCodes.listScopeRequired,
      );
    });

    it('refuses an empty entity type even when the subject is named', () => {
      expect(rejectionCode(() => assertChangeLogListQuery(pageOf({ entityType: '  ' })))).toBe(
        changeLogErrorCodes.listScopeRequired,
      );
    });

    it('accepts an explicitly empty list as a scope that matches nothing', () => {
      // The database answers zero rows; that is the correct answer, not an error.
      // Only a query that names *no* scope is refused.
      expect(() =>
        assertChangeLogListQuery(pageOf({ entityId: undefined, entityIds: [] })),
      ).not.toThrow();
      expect(() =>
        assertChangeLogListQuery(pageOf({ entityId: undefined, scopePairs: [] })),
      ).not.toThrow();
    });

    it('accepts a domain-wide read only when the caller says it authorized it', () => {
      expect(() => assertChangeLogListQuery(pageOf({ entityId: undefined }))).toThrow();

      expect(() =>
        assertChangeLogListQuery(pageOf({ entityId: undefined, authorizedDomainRead: true })),
      ).not.toThrow();
    });

    it('accepts one subject, several subjects, or a unit/service scope', () => {
      expect(() => assertChangeLogListQuery(pageOf())).not.toThrow();
      expect(() =>
        assertChangeLogListQuery(pageOf({ entityId: undefined, entityIds: ['a', 'b'] })),
      ).not.toThrow();
      expect(() =>
        assertChangeLogListQuery(
          pageOf({
            entityId: undefined,
            scopePairs: [{ originUnitId: 'ou-1', serviceId: null }],
          }),
        ),
      ).not.toThrow();
    });
  });

  describe('a read is a page', () => {
    it.each<[string, number]>([
      ['zero', 0],
      ['negative', -1],
      ['fractional', 1.5],
      ['above the maximum', changeLogListLimits.maximumTake + 1],
      ['NaN', Number.NaN],
    ])('refuses a %s page', (_label, take) => {
      expect(rejectionCode(() => assertChangeLogListQuery(pageOf({ take })))).toBe(
        changeLogErrorCodes.listTakeInvalid,
      );
    });

    it('accepts the smallest and the largest page it promises', () => {
      expect(() => assertChangeLogListQuery(pageOf({ take: 1 }))).not.toThrow();
      expect(() =>
        assertChangeLogListQuery(pageOf({ take: changeLogListLimits.maximumTake })),
      ).not.toThrow();
    });

    it('asks the database for one row more than the page, and reports hasMore', async () => {
      const { client, calls } = prismaDouble([row('a'), row('b')], 2);

      const page = await listChangeLogPage(client as never, pageOf({ take: 1 }));

      expect(calls[0].take).toBe(2);
      expect(page.items).toHaveLength(1);
      expect(page.hasMore).toBe(true);
      expect(page.total).toBe(2);
    });

    it('orders by createdAt and then id, so a page boundary cannot skip a row', async () => {
      const { client, calls } = prismaDouble([], 0);

      await listChangeLogPage(client as never, pageOf());

      expect(calls[0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    });

    it('continues from the cursor with the same tie-break', async () => {
      const { client, calls } = prismaDouble([], 0);
      const cursor = { createdAt: new Date('2026-12-22T09:00:00.000Z'), id: 'row-5' };

      await listChangeLogPage(client as never, pageOf({ cursor }));

      expect(JSON.stringify(calls[0].where)).toContain('row-5');
      expect(JSON.stringify(calls[0].where)).toContain('2026-12-22T09:00:00.000Z');
    });
  });

  describe('filtering happens in SQL, not after the fact', () => {
    it('passes the reasons into the query', async () => {
      const { client, calls, counts } = prismaDouble([], 0);

      await listChangeLogPage(client as never, pageOf({ reasons: ['update'] }));

      expect(JSON.stringify(calls[0].where)).toContain('"reason"');
      // The total must count the same rows the page counts, not a wider set.
      expect(JSON.stringify(counts[0])).toContain('"reason"');
    });

    it('passes the date window into the query, one side or both', async () => {
      const { client, calls } = prismaDouble([], 0);
      const after = new Date('2026-12-01T00:00:00.000Z');
      const before = new Date('2026-12-31T00:00:00.000Z');

      await listChangeLogPage(client as never, pageOf({ occurredAtOrAfter: after }));
      await listChangeLogPage(client as never, pageOf({ occurredAtOrAfter: after, occurredAtOrBefore: before }));

      expect(JSON.stringify(calls[0].where)).toContain(after.toISOString());
      expect(JSON.stringify(calls[1].where)).toContain(before.toISOString());
    });

    it('refuses a window that ends before it starts', () => {
      expect(
        rejectionCode(() =>
          assertChangeLogListQuery(
            pageOf({
              occurredAtOrAfter: new Date('2026-12-31T00:00:00.000Z'),
              occurredAtOrBefore: new Date('2026-12-01T00:00:00.000Z'),
            }),
          ),
        ),
      ).toBe(changeLogErrorCodes.listRangeInvalid);
    });
  });
});
