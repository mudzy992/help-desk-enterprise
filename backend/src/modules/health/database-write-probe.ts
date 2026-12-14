
/*
  W1.10 (`BA-xcut-12`): the write proof, in its own file so the controller stays
  wiring and this can be read on its own.

  Inside one transaction, on the real table the application uses, insert a row,
  read it back and compare — then roll back. Why this shape:

  * a `SELECT` proves the role may read; the finding is that it may not *write*
    (W1.2 makes the runtime role DML-only, so a write is the only thing that
    distinguishes it from a read-only connection);
  * `ROLLBACK` means readiness leaves no row behind, so a monitor polling every
    15 s cannot fill a table, and no cleanup job is needed for the probe itself;
  * the insert is into `AppSetting` (key/value) because `key` is unique and the
    probe key is fixed, so two probes racing still cannot both commit — the second
    gets the unique violation and reports a failure instead of a false green.
*/
/**
 * Only the part of the client the probe uses: a transaction that hands back a
 * connection with the two raw methods. Typed structurally so the real
 * `PrismaService`, the generated `PrismaClient` in the integration suite, and a fake
 * in the unit suite all satisfy it without a cast.
 */
export type ReadinessWriteClient = {
  $transaction<T>(
    work: (tx: {
      $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<unknown>;
      $queryRawUnsafe: <R = unknown>(sql: string, ...values: unknown[]) => Promise<R>;
    }) => Promise<T>,
    options?: { readonly timeout?: number; readonly maxWait?: number },
  ): Promise<T>;
};

export async function probeDatabaseWrite(prisma: ReadinessWriteClient, runId: string): Promise<void> {
  const key = `__health_write_probe__:${runId}`;
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(
        'INSERT INTO "AppSetting" ("id", "key", "value", "scope", "isSecret", "description", "createdAt", "updatedAt") ' +
          // `SettingScope` is PUBLIC | PRIVATE; the probe row is never read by any
          // caller (it is rolled back), so PUBLIC is the harmless side.
          `VALUES ($1, $2, $3::jsonb, 'PUBLIC', false, 'readiness write probe', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        key,
        key,
        JSON.stringify({ probe: runId }),
      );
      const rows = await tx.$queryRawUnsafe<Array<{ value: unknown }>>(
        'SELECT "value" FROM "AppSetting" WHERE "key" = $1',
        key,
      );
      const readBack = rows[0]?.value;
      if (readBack === undefined || (readBack as { probe?: string }).probe !== runId) {
        throw new Error('readiness write probe could not read back its own row');
      }
      throw new RollbackReadinessProbe();
    },
    { timeout: 1_500, maxWait: 500 },
  ).catch((error: unknown) => {
    // The rollback is the success signal; anything else is a real failure.
    if (error instanceof RollbackReadinessProbe) return;
    throw error;
  });
}

/** Thrown to abort the probe transaction without an error surfacing to the caller. */
class RollbackReadinessProbe extends Error {
  constructor() {
    super('readiness probe rolled back');
    this.name = 'RollbackReadinessProbe';
  }
}
