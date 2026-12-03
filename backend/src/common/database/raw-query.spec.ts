import { rawQueryOf } from './raw-query';

describe('rawQueryOf (W3.27)', () => {
  it('keeps the receiver, because $queryRaw uses `this`', async () => {
    const client: Record<string, unknown> = {};
    client.$queryRaw = function (this: unknown, strings: TemplateStringsArray, ...values: unknown[]) {
      if (this !== client) {
        throw new TypeError('Cannot read properties of undefined (reading "_createPrismaPromise")');
      }
      return Promise.resolve({ sql: strings.join('?'), values });
    };
    const query = rawQueryOf(client);
    expect(query).not.toBeNull();
    await expect(query!`SELECT ${1}`).resolves.toEqual({
      sql: 'SELECT ?',
      values: [1],
    });
  });

  it('answers null for clients without raw SQL', () => {
    expect(rawQueryOf(null)).toBeNull();
    expect(rawQueryOf(undefined)).toBeNull();
    expect(rawQueryOf({ appSetting: { findMany: async () => [] } })).toBeNull();
    expect(rawQueryOf({ $queryRaw: 'not a function' })).toBeNull();
  });
});
