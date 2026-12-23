import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { randomUUID } from 'node:crypto';
import { expectedSchemaMigration } from '../../common/database/database-runtime-contract';
import { probeDatabaseWrite } from './database-write-probe';
import { probeReadiness } from './health-probes';
import {
  runReadinessDatabaseProbe,
  type ReadinessDatabaseTransaction,
} from './readiness-database-probe';
import {
  assertSchemaCompatibility,
  probeSchemaCompatibility,
} from './schema-compatibility-probe';

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

type MigrationMetadataSetup = (
  tx: ReadinessDatabaseTransaction,
) => Promise<void>;

async function createShadowMigrationTable(
  tx: ReadinessDatabaseTransaction,
): Promise<void> {
  // A transaction-local table shadows the real migration ledger without changing
  // the isolated integration database's public schema or migration records.
  await tx.$executeRawUnsafe(
    'CREATE TEMP TABLE "_prisma_migrations" (' +
      '"migration_name" TEXT NOT NULL, ' +
      '"finished_at" TIMESTAMPTZ NULL, ' +
      '"rolled_back_at" TIMESTAMPTZ NULL' +
      ') ON COMMIT DROP',
  );
}

async function insertMigrationMetadata(
  tx: ReadinessDatabaseTransaction,
  input: {
    readonly migrationName: string;
    readonly finishedAt: Date | null;
    readonly rolledBackAt: Date | null;
  },
): Promise<void> {
  await tx.$executeRawUnsafe(
    'INSERT INTO "_prisma_migrations" ' +
      '("migration_name", "finished_at", "rolled_back_at") VALUES ($1, $2, $3)',
    input.migrationName,
    input.finishedAt,
    input.rolledBackAt,
  );
}

describeIfDatabase('readiness schema compatibility (real PostgreSQL, W9.6)', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const pingDatabase = (signal: AbortSignal) =>
    runReadinessDatabaseProbe(
      prisma,
      async (tx) => {
        await tx.$queryRawUnsafe('SELECT 1');
      },
      { signal },
    );

  function evaluateReadiness(
    setupMigrationMetadata?: MigrationMetadataSetup,
    writeDatabase: (signal: AbortSignal) => Promise<unknown> = (signal) =>
      probeDatabaseWrite(prisma, `w96-${randomUUID()}`, signal),
  ) {
    return probeReadiness({
      pingDatabase,
      pingRedis: async () => 'PONG',
      checkSchema: (signal) => {
        if (setupMigrationMetadata === undefined) {
          return probeSchemaCompatibility(prisma, signal);
        }
        return runReadinessDatabaseProbe(
          prisma,
          async (tx) => {
            await setupMigrationMetadata(tx);
            await assertSchemaCompatibility(tx);
          },
          { signal },
        );
      },
      writeDatabase,
    });
  }

  it('passes readiness against the real migrated schema and the required AppSetting write/read query', async () => {
    const result = await evaluateReadiness();

    expect(result.status).toBe('ok');
    expect(result.checks).toMatchObject({
      database: 'ok',
      schema: 'ok',
      databaseWrite: 'ok',
      redis: 'ok',
    });
  });

  it('fails readiness when migration metadata is absent from the active schema search path', async () => {
    const writeDatabase = jest.fn(async () => undefined);
    const result = await evaluateReadiness(
      async (tx) => {
        // Hide `public._prisma_migrations` for this transaction only. The health
        // query receives PostgreSQL's real undefined-table error; no permanent
        // table or migration record is changed.
        await tx.$executeRawUnsafe('SET LOCAL search_path TO pg_catalog');
      },
      writeDatabase,
    );

    expect(result).toMatchObject({
      status: 'fail',
      checks: { database: 'ok', schema: 'fail', databaseWrite: 'fail' },
      degradedReasons: [],
    });
    expect(writeDatabase).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/_prisma_migrations|undefined_table|database schema/u);
  });

  it('fails readiness when the latest expected migration is missing from the ledger', async () => {
    const writeDatabase = jest.fn(async () => undefined);
    const result = await evaluateReadiness(
      createShadowMigrationTable,
      writeDatabase,
    );

    expect(result.status).toBe('fail');
    expect(result.checks).toMatchObject({ database: 'ok', schema: 'fail', databaseWrite: 'fail' });
    expect(writeDatabase).not.toHaveBeenCalled();
  });

  it('fails readiness while a migration is unfinished, even when the current sentinel is present', async () => {
    const writeDatabase = jest.fn(async () => undefined);
    const result = await evaluateReadiness(
      async (tx) => {
        await createShadowMigrationTable(tx);
        await insertMigrationMetadata(tx, {
          migrationName: expectedSchemaMigration,
          finishedAt: new Date(),
          rolledBackAt: null,
        });
        await insertMigrationMetadata(tx, {
          migrationName: 'future_migration_pending',
          finishedAt: null,
          rolledBackAt: null,
        });
      },
      writeDatabase,
    );

    expect(result.status).toBe('fail');
    expect(result.checks).toMatchObject({ database: 'ok', schema: 'fail', databaseWrite: 'fail' });
    expect(writeDatabase).not.toHaveBeenCalled();
  });

  it('fails readiness when the expected migration was rolled back', async () => {
    const writeDatabase = jest.fn(async () => undefined);
    const result = await evaluateReadiness(
      async (tx) => {
        await createShadowMigrationTable(tx);
        await insertMigrationMetadata(tx, {
          migrationName: expectedSchemaMigration,
          finishedAt: null,
          rolledBackAt: new Date(),
        });
      },
      writeDatabase,
    );

    expect(result.status).toBe('fail');
    expect(result.checks).toMatchObject({ database: 'ok', schema: 'fail', databaseWrite: 'fail' });
    expect(writeDatabase).not.toHaveBeenCalled();
  });
});
