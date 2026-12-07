import { readJsonValue } from './read-json-value';

/*
  W3.75 (`BA-clog-11`): the column is `Json`, Prisma returns `unknown`, and every
  reader cast it to `JsonValue`. This is the check behind that cast: it answers
  "is this a value JSON can hold" and says why not, instead of promising on the
  database's behalf.
*/
describe('readJsonValue (W3.75)', () => {
  it('accepts every JSON shape a diff may hold', () => {
    for (const value of ['text', 0, -1.5, true, false, null, [], [1, 'a', null]]) {
      expect(readJsonValue(value)).toEqual({ ok: true, value });
    }
    const nested = { a: [1, { b: null }], c: { d: 'e' } };
    expect(readJsonValue(nested)).toEqual({ ok: true, value: nested });
  });

  it('refuses values JSON cannot hold, and says which one', () => {
    expect(readJsonValue(undefined)).toEqual({
      ok: false,
      reason: 'a undefined is not a JSON value',
    });
    expect(readJsonValue(Number.NaN)).toEqual({ ok: false, reason: 'a number is not finite' });
    expect(readJsonValue(Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      reason: 'a number is not finite',
    });
    expect(readJsonValue(10n)).toEqual({ ok: false, reason: 'a bigint is not a JSON value' });
    expect(readJsonValue(() => 1)).toEqual({
      ok: false,
      reason: 'a function is not a JSON value',
    });
    expect(readJsonValue(new Date('2026-01-01T00:00:00.000Z'))).toEqual({
      ok: false,
      reason: 'an object is not a plain JSON object',
    });
  });

  it('finds a bad value inside a container, not only at the top', () => {
    expect(readJsonValue({ a: { b: [1, Number.NaN] } })).toEqual({
      ok: false,
      reason: 'a number is not finite',
    });
    expect(readJsonValue([{ ok: true }, { missing: undefined }])).toEqual({
      ok: false,
      reason: 'a undefined is not a JSON value',
    });
  });

  it('refuses a value that contains itself instead of overflowing the stack', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(readJsonValue(cyclic)).toEqual({
      ok: false,
      reason: 'the value contains itself',
    });
    const list: unknown[] = [];
    list.push([list]);
    expect(readJsonValue(list)).toEqual({
      ok: false,
      reason: 'the value contains itself',
    });
  });

  it('accepts a value two keys share — that is legal JSON, not a cycle', () => {
    const shared = { a: 1 };
    const parent = { left: shared, right: shared };
    expect(readJsonValue(parent)).toEqual({ ok: true, value: parent });
  });

  it('walks deep nesting with heap instead of call frames', () => {
    let deep: unknown = 'leaf';
    for (let index = 0; index < 20_000; index += 1) {
      deep = { child: deep };
    }
    expect(readJsonValue(deep).ok).toBe(true);
  });
});
