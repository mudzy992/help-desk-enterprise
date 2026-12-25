import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { buildSupportBundleArchive } from './build-support-bundle-archive';
import { createSupportBundleConfigSnapshotStream } from './stream-support-bundle-config-snapshot';
import { createSupportBundleManifest } from './create-support-bundle-manifest';
import { supportBundleConfigSnapshotFileName } from './observability.constants';
import type {
  SupportBundleConfiguration,
  SupportBundleManifest,
} from './observability.types';
import { computeCatalogStateHash } from '../config-versioning/catalog-state-hash';

const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = databaseUrl ? describe : describe.skip;
const syntheticServiceCount = 6_000;
const integrationRunId = randomUUID();

describeIfDatabase('support bundle large synthetic PostgreSQL acceptance (W9.15)', () => {
  jest.setTimeout(180_000);

  let prisma: PrismaClient | undefined;
  let categoryId: string | null = null;
  const serviceIds: string[] = [];

  const db = (): PrismaClient => {
    if (prisma === undefined) {
      throw new Error('PostgreSQL client not initialized');
    }
    return prisma;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl! }),
    });
    await db().$connect();

    const category = await db().serviceCategory.create({
      data: {
        name: `W915 synthetic category ${integrationRunId}`,
        slug: `w915-synthetic-${integrationRunId}`,
      },
      select: { id: true },
    });
    categoryId = category.id;

    const services = Array.from({ length: syntheticServiceCount }, (_, index) => ({
      id: randomUUID(),
      name: `W915 synthetic service ${integrationRunId} ${String(index).padStart(5, '0')}`,
      slug: `w915-${integrationRunId}-${index}`,
      categoryId: category.id,
      lifecycle: 'ACTIVE' as const,
    }));
    serviceIds.push(...services.map(({ id }) => id));
    await db().service.createMany({ data: services });
  });

  afterAll(async () => {
    const client = prisma;
    if (client === undefined) return;
    try {
      if (serviceIds.length > 0) {
        await client.service.deleteMany({ where: { id: { in: serviceIds } } });
      }
      if (categoryId !== null) {
        await client.serviceCategory.deleteMany({ where: { id: categoryId } });
      }
    } finally {
      await client.$disconnect();
    }
  });

  it('pages real catalog rows into a valid ZIP and preserves the complete catalog hash', async () => {
    const generatedAt = new Date();
    const configuration: SupportBundleConfiguration = {
      auditRetentionDays: 90,
      requestLogRetentionDays: 14,
      supportBundleEnabled: true,
      includeConfigSnapshot: true,
      includeRecentLogs: false,
      includeAuditExport: false,
      recentLogsMinutes: 60,
    };

    const { archive, expectedCatalogStateHash } = await db().$transaction(
      async (transaction) => {
        const [services, forms] = await Promise.all([
          transaction.service.findMany(),
          transaction.formVersion.findMany(),
        ]);
        const expectedCatalogStateHash = computeCatalogStateHash(services, forms);
        const configSnapshotJson = createSupportBundleConfigSnapshotStream({
          prisma: transaction,
          settings: {},
          capturedAt: generatedAt,
        });
        const manifest: SupportBundleManifest = createSupportBundleManifest({
          generatedAt,
          requestId: `w915-${integrationRunId}`,
          actorUserId: 'w915-synthetic-acceptance',
          configuration,
          parts: ['manifest.json', supportBundleConfigSnapshotFileName],
        });
        const archive = await buildSupportBundleArchive({
          generatedAt,
          manifest,
          configSnapshotJson,
          auditExportJson: null,
          recentLogsJsonl: null,
        });
        return { archive, expectedCatalogStateHash };
      },
      { isolationLevel: 'RepeatableRead', maxWait: 15_000, timeout: 150_000 },
    );

    try {
      const zipChunks: Buffer[] = [];
      for await (const chunk of archive.stream) {
        zipChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const zip = await JSZip.loadAsync(Buffer.concat(zipChunks));
      const serializedSnapshot = await zip
        .file(supportBundleConfigSnapshotFileName)!
        .async('string');
      const snapshot = JSON.parse(serializedSnapshot) as {
        readonly catalogStateHash: string;
        readonly catalog: { readonly services: readonly { readonly id: string }[] };
      };
      const fixtureIds = new Set(serviceIds);
      const exportedFixtureIds = snapshot.catalog.services
        .map(({ id }) => id)
        .filter((id) => fixtureIds.has(id))
        .sort();

      expect(exportedFixtureIds).toEqual([...serviceIds].sort());
      expect(snapshot.catalogStateHash).toBe(expectedCatalogStateHash);
      expect(archive).not.toHaveProperty('buffer');
    } finally {
      await archive.cleanup();
    }
  });
});
