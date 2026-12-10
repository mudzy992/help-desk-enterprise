import {
  settingsRevisionId,
  settingsRevisionInitialValue,
} from './settings-revision';

export function createInMemorySettingsPrisma() {
  const settings = new Map<
    string,
    {
      key: string;
      value: unknown;
      scope: string;
      isSecret: boolean;
      description: string;
    }
  >();
  // W3.26: seeded like the migration seeds the real table, so a double and a
  // database number their first write the same way (revision 1 exists, the first
  // bump produces 2).
  const revisions = new Map<string, bigint>([
    [settingsRevisionId, settingsRevisionInitialValue],
  ]);
  const changeLogs: Array<{
    /** W3.58: the row id, so a reset child can name the entry it was caused by. */
    id?: string;
    entityType: string;
    entityId: string;
    reason: string;
    diff: {
      action: string;
      resourceType: string;
      resourceId: string;
      before: unknown;
      after: unknown;
      changes: readonly { path: string; before: unknown; after: unknown }[];
    };
    actorUserId: string | null;
    /** W3.57: the correlation id the row commits to (`null` when none). */
    requestId?: string | null;
    /** W3.58: the parent row, for an entry written by a dependency reset. */
    causationId?: string | null;
  }> = [];
  const prisma = {
    appSetting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        settings.get(where.key) ?? null,
      findMany: async ({ select }: { select?: { key?: true; value?: true } } = {}) =>
        [...settings.values()].map((row) => {
          if (select === undefined) {
            return row;
          }
          // Paket 5.3.3: the dependency resolver only asks for key/value.
          return {
            ...(select.key === true ? { key: row.key } : {}),
            ...(select.value === true ? { value: row.value } : {}),
          };
        }),
      /*
        Prisma accepts both shapes (`key: 'x'` and `key: { in: [...] }`). The
        install wizard's package reset deletes a whole list of keys in one call,
        so a double that only understood the single-key form would silently
        delete nothing and let a broken reset pass its tests.
      */
      deleteMany: async ({ where }: { where: { key: string | { in: readonly string[] } } }) => {
        const keys = typeof where.key === 'string' ? [where.key] : where.key.in;
        let count = 0;
        for (const key of keys) {
          if (settings.delete(key)) count += 1;
        }
        return { count };
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: {
          key: string;
          value: unknown;
          scope: string;
          isSecret: boolean;
          description: string;
        };
        update: {
          value: unknown;
          scope: string;
          isSecret: boolean;
          description: string;
        };
      }) => {
        const current = settings.get(where.key);
        const next = current === undefined ? create : { ...current, ...update };
        settings.set(where.key, next);
        return next;
      },
    },
    /* W3.72 (`BA-clog-08`): the recorder reads the chain head and takes the
       transaction-scoped lock before it writes. This double keeps no chain, so
       every row links to the genesis digest — these tests assert what was written,
       and the chain itself is proven by its own spec and against PostgreSQL. */
    $executeRaw: async () => 0,
    changeLog: {
      findFirst: async () => null,
      /* W3.58: the real client assigns a cuid and returns the row; the double does
         the same, because a child entry's `causationId` is that id. */
      create: async ({ data }: { data: Omit<(typeof changeLogs)[number], 'id'> }) => {
        const row = { id: `changelog-${changeLogs.length + 1}`, ...data };
        changeLogs.push(row);
        return row;
      },
    },
    /**
     * W3.25 (`BA-settings-02`): the settings revision, with the same semantics
     * as `bumpSettingsRevision` — created at 1, incremented afterwards, shared by
     * every "instance" that uses this double (that is the point: two services
     * over one double behave like two processes over one database).
     */
    configRevision: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { id: string };
        create: { id: string; revision: bigint };
        update: { revision: { increment: bigint } };
        select: { revision: true };
      }) => {
        const current = revisions.get(where.id);
        const next = current === undefined ? create.revision : current + update.revision.increment;
        revisions.set(where.id, next);
        return { revision: next };
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const revision = revisions.get(where.id);
        return revision === undefined ? null : { revision };
      },
    },
    /**
     * Paket 5.3.3: the dependency gate throws *inside* the transaction once a
     * write would strand a dependent, so the double has to roll back like
     * Prisma does — otherwise a spec would \"see\" rows the real database never
     * kept.
     */
    $transaction: async (callback: (client: unknown) => Promise<unknown>) => {
      const settingsBefore = new Map(settings);
      const revisionsBefore = new Map(revisions);
      const changeLogCountBefore = changeLogs.length;
      try {
        return await callback(prisma);
      } catch (error) {
        settings.clear();
        for (const [key, row] of settingsBefore) {
          settings.set(key, row);
        }
        changeLogs.length = changeLogCountBefore;
        revisions.clear();
        for (const [id, revision] of revisionsBefore) revisions.set(id, revision);
        throw error;
      }
    },
  };
  return {
    prisma,
    changeLogs,
    getStored: (key: string) => settings.get(key),
    getRevision: (id: string) => revisions.get(id) ?? null,
  };
}
