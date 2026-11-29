/**
 * W2.37d — the audit writer double.
 *
 * **Zašto postoji.** Do W2.37c je svaki write-path spec mock-ao tačno onaj sloj
 * koji odbija zapis (`record-*-change`, `append-audit-log`, `record-audit-entry`).
 * Zato je `metadata: { before, dependencies }` u `group.deleted` prošao kroz 77
 * mock mjesta i kroz zeleni CI, a u produkciji je svako brisanje grupe padalo na
 * `AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies` — unutar
 * transakcije, pa se ništa nije obrisalo.
 *
 * Ovaj double ne gasi politiku: poziva **stvarni** modul pisca (kroz
 * `requireActual` u spec-u) nad lažnim transakcionim klijentom, pa se izvršavaju
 * `appendAuditLog` → `prepareAuditEntry` (registar akcija, allowlista metadata,
 * scope pravilo, registar entity tipova) i izračuna se hash lanca. Test koji
 * pošalje ključ koji registar ne dozvoljava **pada**, sa istom greškom koju bi
 * vidio operater.
 *
 * Modul je namjerno bez `jest` globala: spec pravi `jest.fn(double.run)` pa
 * zadržava `toHaveBeenCalledWith` tvrdnje, a ovaj fajl ostaje običan TS koji se
 * kompajlira i u produkcijskom buildu (nikad se ne uvozi u produkcijski kod).
 */

export type AuditWriterInput = {
  readonly action: string;
  readonly entityId: string;
  readonly actorUserId: string | null;
  readonly requestId: string | null;
  readonly metadata: unknown;
  readonly organizationalUnitId?: string | null;
};

export type AuditWriterFn = (
  client: unknown,
  input: never,
) => Promise<void>;

export type RecordedAuditRow = {
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly organizationalUnitId: string | null;
  readonly metadata: Record<string, unknown>;
};

export type AuditWriterDouble = {
  /** The validating implementation; wrap it in `jest.fn()` in the spec. */
  readonly run: (client: unknown, input: AuditWriterInput) => Promise<void>;
  /** Rows the real writer would have committed, in call order. */
  readonly rows: readonly RecordedAuditRow[];
  reset: () => void;
};

const doubles = new Map<string, AuditWriterDouble>();

/**
 * @param name stable key so a spec can inspect the same double it mocked with
 * @param actualWrite the **real** writer (`jest.requireActual(path).<fn>`)
 */
export function createAuditWriterDouble(
  name: string,
  actualWrite: (client: unknown, input: never) => Promise<void>,
): AuditWriterDouble {
  const rows: RecordedAuditRow[] = [];
  /*
   * Neki pisci ne pišu samo audit: `recordServiceCatalogChange` prvo upiše
   * `changeLog` red, pa audit. Zato je klijent permissivan — svaki nepoznati model
   * dobije bezopasne metode, a `auditLog.create` je jedino mjesto koje se pamti.
   */
  const genericModel = {
    create: async ({ data }: { data: unknown }) => data,
    createMany: async () => ({ count: 0 }),
    findFirst: async () => null,
    findUnique: async () => null,
    findMany: async () => [],
    update: async ({ data }: { data: unknown }) => data,
    updateMany: async () => ({ count: 0 }),
    delete: async ({ where }: { where: unknown }) => where,
    deleteMany: async () => ({ count: 0 }),
    count: async () => 0,
    upsert: async ({ create }: { create: unknown }) => create,
  };
  const client: Record<string, unknown> = new Proxy(
    {
      $executeRaw: async () => 1,
    },
    {
      get: (target, property) => {
        if (property in target) {
          return (target as Record<string, unknown>)[property as string];
        }
        if (property === 'auditLog') {
          return auditLog;
        }
        return genericModel;
      },
    },
  );
  const auditLog = {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        rows.push({
          action: String(data.action),
          entityType: String(data.entityType),
          entityId: String(data.entityId),
          organizationalUnitId:
            data.organizationalUnitId === null || data.organizationalUnitId === undefined
              ? null
              : String(data.organizationalUnitId),
          metadata: (data.metadata ?? {}) as Record<string, unknown>,
        });
        return data;
      },
  };
  const double: AuditWriterDouble = {
    run: async (_client, input) => {
      await actualWrite(client, input as never);
    },
    rows,
    reset: () => {
      rows.length = 0;
    },
  };
  doubles.set(name, double);
  return double;
}

/** The same double instance the mocked module uses; `undefined` before the mock ran. */
export function getAuditWriterDouble(name: string): AuditWriterDouble | undefined {
  return doubles.get(name);
}

/**
 * Every recorded row, across writers — for a spec that wants to assert the whole
 * audit trail rather than one writer's payload.
 */
export function recordedAuditRows(name: string): readonly RecordedAuditRow[] {
  return doubles.get(name)?.rows ?? [];
}

/** Test hygiene: keeps a `beforeEach` from leaking rows between cases. */
export function resetAuditWriterDoubles(): void {
  for (const double of doubles.values()) {
    double.reset();
  }
}
