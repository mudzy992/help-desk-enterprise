/**
 * W3.25 (`BA-settings-02`): the settings table has one monotonic revision.
 *
 * Why a row and not a timestamp: `AppSetting.updatedAt` is per row, so "did
 * anything change since I cached?" would be a scan (or an `ORDER BY updatedAt`
 * that a delete or a reset never moves). One counter, bumped **inside the same
 * transaction** as the write, answers that question with a single primary-key
 * read, survives restarts, and is identical on every instance because it lives
 * in the database.
 *
 * Why `BigInt`: the counter is never reset. `INTEGER` would be the same overflow
 * trap as `BA-security-audit-webhook-11`; the API converts to `Number` only at
 * the edges (payloads, logs), where 2^53 is far away.
 */
export const settingsRevisionId = 'settings';
export const settingsRevisionInitialValue = 1n;

export type SettingsRevisionClient = {
  readonly configRevision: {
    upsert: (args: {
      where: { id: string };
      create: { id: string; revision: bigint };
      update: { revision: { increment: bigint } };
      select: { revision: true };
    }) => Promise<{ revision: bigint }>;
    findUnique: (args: {
      where: { id: string };
      select: { revision: true };
    }) => Promise<{ revision: bigint } | null>;
  };
};

/**
 * Bumps the revision. Must be called inside the transaction that writes the
 * settings: a bump outside it would announce a change that can still roll back,
 * and a rollback would leave a gap that no instance can interpret.
 */
export async function bumpSettingsRevision(
  client: SettingsRevisionClient,
): Promise<bigint> {
  const row = await client.configRevision.upsert({
    where: { id: settingsRevisionId },
    create: { id: settingsRevisionId, revision: settingsRevisionInitialValue },
    update: { revision: { increment: 1n } },
    select: { revision: true },
  });
  return row.revision;
}

/**
 * The current revision, or the initial value when the row is missing (a
 * database migrated before this package, or a test double without the table).
 */
export async function readSettingsRevision(
  client: SettingsRevisionClient,
): Promise<bigint> {
  const row = await client.configRevision.findUnique({
    where: { id: settingsRevisionId },
    select: { revision: true },
  });
  return row?.revision ?? settingsRevisionInitialValue;
}

/** JSON/log-safe view of a revision (2^53 is ~9 quadrillion settings saves). */
export function settingsRevisionNumber(revision: bigint): number {
  return Number(revision);
}
