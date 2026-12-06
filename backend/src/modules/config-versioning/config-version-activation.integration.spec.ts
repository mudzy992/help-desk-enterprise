import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { lockConfigActivation } from './lock-config-activation';
import { mapActiveVersionConflict } from './map-active-version-conflict';
import {
  computeConfigSnapshotIntegrity,
  readConfigSnapshotIntegrityState,
  readVerifiedConfigSnapshot,
} from './config-snapshot-integrity';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import type { ConfigSnapshot } from './config-versioning.types';

/*
  W3.27 (`BA-config-versioning-04`) against a real PostgreSQL, with two
  connections. Three things only the database can prove:

  1. the partial unique index refuses a second ACTIVE row - even from a writer
     that never took the lock (psql, a future code path);
  2. the advisory lock really serialises two activations: the second one reads the
     state machine *after* the first commits, which is what makes "which version
     was active?" an answer instead of a guess;
  3. the status compare-and-set lets exactly one of two writers promote the same
     candidate, so the loser gets `CONFIG_STALE` and writes nothing.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const stamp = `${Date.now()}-${process.pid}`;

const emptySnapshot = {
  schemaVersion: 1,
  capturedAt: '2026-12-06T08:00:00.000Z',
  scopes: [],
  rollbackOfVersion: null,
  settings: {},
  routing: { configuration: null, rules: [] },
  sla: { calendars: [], policies: [], escalations: [] },
  catalog: { organizationalUnits: [], categories: [], services: [], forms: [] },
  templates: { responseTemplates: [], playbooks: [] },
};

describeIfDatabase('config version activation (W3.27)', () => {
  jest.setTimeout(120_000);
  let clientA: PrismaClient;
  let clientB: PrismaClient;
  const createdIds: string[] = [];

  beforeAll(() => {
    clientA = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    clientB = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterEach(async () => {
    if (createdIds.length > 0) {
      await clientA.configVersion.deleteMany({ where: { id: { in: createdIds } } });
      createdIds.length = 0;
    }
  });

  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  async function createVersion(
    version: number,
    status: 'DRAFT' | 'VALIDATED' | 'ACTIVE',
  ): Promise<{ readonly id: string; readonly version: number }> {
    const row = await clientA.configVersion.create({
      data: {
        version,
        status,
        snapshot: emptySnapshot,
        releaseNotes: `W3.27 ${stamp}`,
        ...(status === 'ACTIVE' ? { activatedAt: new Date() } : {}),
      },
      select: { id: true },
    });
    createdIds.push(row.id);
    return { id: row.id, version };
  }

  async function nextVersion(): Promise<number> {
    const latest = await clientA.configVersion.findFirst({
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return (latest?.version ?? 0) + 1;
  }

  async function activeVersions(): Promise<readonly number[]> {
    const rows = await clientA.configVersion.findMany({
      where: { status: 'ACTIVE' },
      select: { version: true },
      orderBy: { version: 'asc' },
    });
    return rows.map((row) => row.version);
  }

  it('refuses a second ACTIVE row at the database, not only in the service', async () => {
    const version = await nextVersion();
    await createVersion(version, 'ACTIVE');
    const secondId = (await createVersion(version + 1, 'VALIDATED')).id;

    const failure = await clientA.configVersion
      .update({ where: { id: secondId }, data: { status: 'ACTIVE' } })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(failure).not.toBeNull();
    expect(mapActiveVersionConflict(failure)).toBeInstanceOf(ConfigVersioningError);
    expect((mapActiveVersionConflict(failure) as ConfigVersioningError).code).toBe(
      configVersioningErrorCodes.stale,
    );
    // The invariant held: exactly one ACTIVE row, and the loser is untouched.
    const stored = await clientA.configVersion.findUnique({
      where: { id: secondId },
      select: { status: true },
    });
    expect(stored?.status).toBe('VALIDATED');
  });

  it('serialises two activations: the waiter reads what the winner committed', async () => {
    const winner = await createVersion(await nextVersion(), 'VALIDATED');
    const waiter = await createVersion(await nextVersion(), 'VALIDATED');
    const winnerId = winner.id;
    const waiterId = waiter.id;

    const order: string[] = [];
    const activate = async (
      client: PrismaClient,
      id: string,
      label: string,
    ): Promise<void> => {
      await client.$transaction(async (transaction) => {
        await lockConfigActivation(transaction);
        order.push(`${label}:locked`);
        if (label === 'first') {
          // Hold the lock long enough that the second transaction is provably
          // waiting rather than merely scheduled later.
          await new Promise((resolve) => setTimeout(resolve, 300));
          await transaction.configVersion.updateMany({
            where: { id, status: 'VALIDATED' },
            data: { status: 'ACTIVE', activatedAt: new Date() },
          });
          order.push('first:committed');
          return;
        }
        // What the second activation sees now must include the first one.
        const active = await transaction.configVersion.findFirst({
          where: { status: 'ACTIVE' },
          select: { id: true },
        });
        order.push(`second:saw=${active?.id === winnerId ? 'winner' : 'something-else'}`);
        await transaction.configVersion.updateMany({
          where: { id, status: 'VALIDATED' },
          data: { status: 'ACTIVE', activatedAt: new Date() },
        });
      });
    };

    const first = activate(clientA, winnerId, 'first');
    const second = activate(clientB, waiterId, 'second');

    await expect(first).resolves.toBeUndefined();
    // The second one cannot win the invariant: it sees the first activation and
    // its own write is refused by the unique index.
    await expect(second).rejects.toBeDefined();

    expect(order).toContain('first:committed');
    expect(order).toContain('second:saw=winner');
    expect(await activeVersions()).toEqual([winner.version]);
  });

  it('lets exactly one of two locked writers promote the candidate', async () => {
    const candidateId = (await createVersion(await nextVersion(), 'VALIDATED')).id;

    // The production shape: lock, read the state machine under it, then promote
    // with a status predicate. The loser does not "lose a race" - it arrives
    // second and sees that the decision is no longer available to it.
    const attempt = async (
      client: PrismaClient,
    ): Promise<'promoted' | 'refused'> =>
      client.$transaction(async (transaction) => {
        await lockConfigActivation(transaction);
        const candidate = await transaction.configVersion.findUnique({
          where: { id: candidateId },
          select: { status: true },
        });
        if (candidate?.status !== 'VALIDATED') {
          return 'refused';
        }
        const promoted = await transaction.configVersion.updateMany({
          where: { id: candidateId, status: 'VALIDATED' },
          data: { status: 'ACTIVE', activatedAt: new Date() },
        });
        return promoted.count === 1 ? 'promoted' : 'refused';
      });

    const outcomes = await Promise.all([attempt(clientA), attempt(clientB)]);

    expect(outcomes.filter((outcome) => outcome === 'promoted')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'refused')).toHaveLength(1);
    expect(await activeVersions()).toHaveLength(1);
  });
});

/*
  Daily CI run 47628140588 (2026-12-06) closed with a *real* PostgreSQL round trip for
  the reason this package exists: the promoted row answered `CONFIG_SNAPSHOT_CORRUPTED`
  with `expectedBytes === actualBytes` and two different hashes. The write had replaced
  the snapshot (the apply materialises catalog/template rows) and kept the candidate's
  fingerprint. What the database must now guarantee is that a row written *with* its
  fingerprint reads back as `ok` — and that a row written without that discipline does
  not, so the regression can never pass silently again.
*/
describeIfDatabase('config version snapshot fingerprint (daily CI 47628140588)', () => {
  jest.setTimeout(120_000);
  let client: PrismaClient;
  const inserted: string[] = [];

  beforeAll(() => {
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterEach(async () => {
    if (inserted.length > 0) {
      await client.configVersion.deleteMany({ where: { id: { in: inserted } } });
      inserted.length = 0;
    }
  });

  afterAll(async () => {
    await client.$disconnect();
  });

  /**
   * `applied` is the candidate plus what an apply materialises: the catalog state hash
   * is recomputed (`apply-catalog-snapshot.ts` writes `catalogStateHash`), a 64-hex
   * string — same length, different value, which is why the incident reported
   * `expectedBytes === actualBytes`.
   */
  function applyMaterialisedDifference(): {
    readonly candidate: ConfigSnapshot;
    readonly applied: ConfigSnapshot;
  } {
    const candidate: ConfigSnapshot = {
      ...createConfigSnapshotFixture(),
      catalogStateHash: 'a'.repeat(64),
    };
    const applied: ConfigSnapshot = { ...candidate, catalogStateHash: 'f'.repeat(64) };
    return { candidate, applied };
  }

  async function insertVersion(input: {
    readonly snapshot: ConfigSnapshot;
    readonly snapshotHash: string;
    readonly snapshotBytes: number;
    readonly status: 'VALIDATED' | 'ACTIVE';
    readonly releaseNotes: string;
  }): Promise<string> {
    const latest = await client.configVersion.findFirst({
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const row = await client.configVersion.create({
      data: {
        version: (latest?.version ?? 0) + 1,
        status: input.status,
        ...(input.status === 'ACTIVE' ? { activatedAt: new Date() } : {}),
        snapshot: input.snapshot as never,
        snapshotHash: input.snapshotHash,
        snapshotBytes: input.snapshotBytes,
        releaseNotes: input.releaseNotes,
      },
      select: { id: true },
    });
    inserted.push(row.id);
    return row.id;
  }

  it('reads back ok when the promoted snapshot and its fingerprint were written together', async () => {
    const { candidate, applied } = applyMaterialisedDifference();
    const integrity = computeConfigSnapshotIntegrity(applied);
    const id = await insertVersion({
      snapshot: applied,
      snapshotHash: integrity.hash,
      snapshotBytes: integrity.bytes,
      status: 'ACTIVE',
      releaseNotes: `W3.67b ${stamp}`,
    });

    const readBack = await client.configVersion.findUniqueOrThrow({
      where: { id },
      select: { version: true, snapshot: true, snapshotHash: true, snapshotBytes: true },
    });
    expect(readConfigSnapshotIntegrityState(readBack)).toBe('ok');
    expect(() => readVerifiedConfigSnapshot(readBack)).not.toThrow();
    // The JSONB round trip must not move the serialization the hash is taken over.
    expect(computeConfigSnapshotIntegrity(readBack.snapshot).hash).toBe(integrity.hash);
    expect(computeConfigSnapshotIntegrity(readBack.snapshot).bytes).toBe(integrity.bytes);
    // And the write was not a no-op: `applied` is not the candidate.
    expect(computeConfigSnapshotIntegrity(candidate).hash).not.toBe(integrity.hash);
  });

  it('reports corrupt when the snapshot was replaced and the fingerprint was not', async () => {
    const { candidate, applied } = applyMaterialisedDifference();
    const candidateIntegrity = computeConfigSnapshotIntegrity(candidate);
    const appliedIntegrity = computeConfigSnapshotIntegrity(applied);
    const id = await insertVersion({
      snapshot: applied,
      snapshotHash: candidateIntegrity.hash,
      snapshotBytes: candidateIntegrity.bytes,
      status: 'VALIDATED',
      releaseNotes: `W3.67b stale ${stamp}`,
    });

    const readBack = await client.configVersion.findUniqueOrThrow({
      where: { id },
      select: { version: true, snapshot: true, snapshotHash: true, snapshotBytes: true },
    });
    expect(readConfigSnapshotIntegrityState(readBack)).toBe('corrupt');
    // Same serialized size, different content — exactly what the incident reported.
    expect(computeConfigSnapshotIntegrity(readBack.snapshot).bytes).toBe(
      appliedIntegrity.bytes,
    );
    expect(appliedIntegrity.bytes).toBe(candidateIntegrity.bytes);
    expect(appliedIntegrity.hash).not.toBe(candidateIntegrity.hash);
  });
});
