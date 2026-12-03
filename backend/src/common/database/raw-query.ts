/**
 * Calling raw SQL through Prisma's `$queryRaw`.
 *
 * `$queryRaw` is a prototype method that reaches for `this` (`_createPrismaPromise`),
 * so it has to be called **on** the client. Pulling it into a local variable -
 * `const query = transaction.$queryRaw` - throws at runtime with
 * "Cannot read properties of undefined (reading '_createPrismaPromise')", which is
 * exactly how `W3.26` broke the install wizard (`/install/login-provider` -> 500)
 * while every unit test stayed green.
 *
 * One helper, so the next person writing a lock does not have to know that.
 */
export type RawQueryTag = (
  strings: TemplateStringsArray,
  ...values: readonly unknown[]
) => Promise<unknown>;

/**
 * Returns a callable view of the client's `$queryRaw` that keeps the receiver, or
 * `null` when the client has no raw SQL (the hand-written delegates in unit tests
 * and the in-memory settings double). Callers treat `null` as "this database
 * cannot lock - behave as before".
 */
export function rawQueryOf(client: unknown): RawQueryTag | null {
  if (client === null || typeof client !== 'object') {
    return null;
  }
  const candidate = (client as { $queryRaw?: unknown }).$queryRaw;
  if (typeof candidate !== 'function') {
    return null;
  }
  return (strings, ...values) =>
    Reflect.apply(candidate, client, [strings, ...values]) as Promise<unknown>;
}
