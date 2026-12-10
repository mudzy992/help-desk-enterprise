import { buildChangeLogDiff } from './build-change-log-diff';
import { assertChangeLogDiffBudget } from './change-log-diff-budget';
import {
  changeLogActions,
  changeLogDiffLimits,
  changeLogEntityTypes,
  changeLogErrorCodes,
} from './change-log.constants';
import { asChangeLogTransaction } from './change-log-transaction';
import { recordChangeLog } from './record-change-log';

/*
  W3.80 (`BA-clog-16`): the diff writer now has a budget, and these are the
  properties that make it a budget rather than a wish:

  - a value that is not JSON (a cycle, `NaN`, a `Date`, a `BigInt`, `undefined`, a
    function) is refused **by name**, because storing it would store something
    other than what was diffed;
  - depth, node count, string length and serialized size are bounded, so the
    recursion in the canonicalizer cannot be the thing that fails;
  - the values are measured **together**, because `before` and `after` become one
    row;
  - a shared child is not a cycle (that is legal JSON, and the reader makes the
    same distinction on the other side);
  - a refused write happens **before** anything is read or written: no chain head,
    no advisory lock, no row.
*/
describe('change log diff budget (W3.80)', () => {
  const nested = (depth: number): unknown => {
    let value: unknown = 'leaf';
    for (let level = 0; level < depth; level += 1) {
      value = { level: value };
    }
    return value;
  };

  it('measures a normal payload and accepts it', () => {
    const measured = assertChangeLogDiffBudget({
      values: [
        { label: 'before', value: { value: 'local', nested: { a: 1 } } },
        { label: 'after', value: { value: 'entra_ad', nested: { a: 2 } } },
      ],
    });
    expect(measured.depth).toBeGreaterThan(1);
    expect(measured.nodes).toBeGreaterThan(0);
    expect(measured.bytes).toBeGreaterThan(0);
    expect(measured.longestString).toBeGreaterThan(0);
  });

  it('refuses a value that contains itself', () => {
    const cyclic: Record<string, unknown> = { value: 'a' };
    cyclic.self = cyclic;
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'before', value: cyclic }] }))
      .toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffNotJson }));
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'before', value: cyclic }] }))
      .toThrow(/contains itself/u);
  });

  it('accepts a value that merely shares a child with another branch', () => {
    const shared = { value: 'same' };
    expect(() =>
      assertChangeLogDiffBudget({
        values: [{ label: 'before', value: { left: shared, right: shared } }],
      }),
    ).not.toThrow();
  });

  it.each([
    ['NaN', Number.NaN, /not finite/u],
    ['Infinity', Number.POSITIVE_INFINITY, /not finite/u],
    ['a BigInt', BigInt(7), /is not a JSON value/u],
    ['a Date', new Date(0), /not a plain JSON object/u],
    ['undefined', undefined, /is not a JSON value/u],
    ['a function', () => 'x', /is not a JSON value/u],
    ['a class instance', new (class Point {})(), /not a plain JSON object/u],
  ])('refuses %s instead of storing something else', (_label, value, reason) => {
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'after', value }] }))
      .toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffNotJson }));
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'after', value }] }))
      .toThrow(reason);
  });

  it('refuses a value deeper than the budget, before anything recurses over it', () => {
    const tooDeep = nested(changeLogDiffLimits.maximumDepth + 5);
    expect(() =>
      assertChangeLogDiffBudget({ values: [{ label: 'after', value: tooDeep }] }),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffBudgetExceeded }));
    expect(() =>
      buildChangeLogDiff({
        action: changeLogActions.update,
        resourceType: changeLogEntityTypes.setting,
        resourceId: 'private.auth.mode',
        before: { value: 'local' },
        after: tooDeep as never,
      }),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffBudgetExceeded }));
  });

  it('refuses more nodes than the budget', () => {
    const wide = Array.from(
      { length: changeLogDiffLimits.maximumNodes + 1 },
      (_entry, index) => index,
    );
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'after', value: wide }] }))
      .toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffBudgetExceeded }));
  });

  it('refuses one string longer than the budget', () => {
    const long = 'x'.repeat(changeLogDiffLimits.maximumStringLength + 1);
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'before', value: long }] }))
      .toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffBudgetExceeded }));
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'before', value: long }] }))
      .toThrow(/characters/u);
  });

  it('refuses a payload whose two halves are each legal but together are too large', () => {
    const half = 'y'.repeat(changeLogDiffLimits.maximumStringLength);
    const many = Array.from({ length: 3 }, () => half);
    // Each side is under the byte budget on its own; the row is not.
    expect(() => assertChangeLogDiffBudget({ values: [{ label: 'before', value: many }] }))
      .not.toThrow();
    expect(() =>
      assertChangeLogDiffBudget({
        values: [
          { label: 'before', value: many },
          { label: 'after', value: many },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffBudgetExceeded }));
  });

  it('quotes only a bounded path, so the refusal itself stays small', () => {
    let value: Record<string, unknown> = { value: Number.NaN };
    for (let level = 0; level < 8; level += 1) {
      value = { [`level${level}`]: value };
    }
    try {
      assertChangeLogDiffBudget({ values: [{ label: 'after', value }] });
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as Error).message.length).toBeLessThan(400);
    }
  });
});

describe('recordChangeLog refuses an oversized payload without touching the database (W3.80)', () => {
  const createClient = () => {
    const created: Record<string, unknown>[] = [];
    const calls = { lock: 0, head: 0 };
    const client = {
      $executeRaw: async () => {
        calls.lock += 1;
        return 0;
      },
      changeLog: {
        findFirst: async () => {
          calls.head += 1;
          return null;
        },
        create: (args: { data: Record<string, unknown> }) => {
          created.push(args.data);
          return Promise.resolve({ id: 'clrow_1' });
        },
      },
    };
    return { client, created, calls };
  };

  const legalDiff = () =>
    buildChangeLogDiff({
      action: changeLogActions.update,
      resourceType: changeLogEntityTypes.setting,
      resourceId: 'private.auth.mode',
      before: { value: 'local' },
      after: { value: 'entra_ad' },
    });

  const base = {
    entityType: changeLogEntityTypes.setting,
    entityId: 'private.auth.mode',
    reason: 'Switch provider',
    actorUserId: 'admin-1',
  };

  it('writes nothing when the assembled payload carries a cycle', () => {
    const { client, created, calls } = createClient();
    const diff = legalDiff() as unknown as Record<string, unknown>;
    diff.after = { value: diff };
    return expect(
      recordChangeLog(asChangeLogTransaction(client), { ...base, diff } as never),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.diffNotJson }).then(() => {
      expect(created).toEqual([]);
      expect(calls).toEqual({ lock: 0, head: 0 });
    });
  });

  it('writes nothing when the payload is over the byte budget', async () => {
    const { client, created, calls } = createClient();
    const big = Array.from({ length: 6 }, () =>
      'z'.repeat(changeLogDiffLimits.maximumStringLength),
    );
    const diff = { ...legalDiff(), after: { value: big } };
    await expect(
      recordChangeLog(asChangeLogTransaction(client), { ...base, diff } as never),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.diffBudgetExceeded });
    expect(created).toEqual([]);
    expect(calls).toEqual({ lock: 0, head: 0 });
  });

  it('still records a legal payload', async () => {
    const { client, created } = createClient();
    await expect(
      recordChangeLog(asChangeLogTransaction(client), { ...base, diff: legalDiff() } as never),
    ).resolves.toEqual({ id: 'clrow_1' });
    expect(created).toHaveLength(1);
  });
});
