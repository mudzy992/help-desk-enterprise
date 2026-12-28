import JSZip from 'jszip';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { SupportBundleService } from './support-bundle.service';
import { recordSupportBundleAudit } from './record-support-bundle-audit';
import { stableJsonStringify } from '../config-versioning/catalog-state-hash';
import { supportBundleConfigSnapshotFileName } from './observability.constants';

jest.mock('./record-support-bundle-audit', () => ({
  recordSupportBundleAudit: jest.fn().mockResolvedValue(undefined),
}));

type SyntheticService = {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly categoryId: string;
  readonly lifecycle: string;
  readonly availability: string;
  readonly classification: string;
  readonly requiresApproval: boolean;
  readonly isConfidentialDefault: boolean;
  readonly autoAssignStrategy: string;
  readonly slaProfileId: string | null;
  readonly policyPackId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

const syntheticServiceCount = 6_000;
const pageSize = 128;

describe('support bundle bounded-memory generation', () => {
  it('writes a complete, consistent large catalog without buffering the archive or whole table pages', async () => {
    const syntheticServiceAt = (index: number): SyntheticService => ({
      id: `service-${String(index).padStart(6, '0')}`,
      name: `Synthetic service ${String(index).padStart(6, '0')}`,
      slug: `synthetic-service-${index}`,
      categoryId: `category-${index % 17}`,
      lifecycle: 'ACTIVE',
      availability: 'STANDARD',
      classification: 'INTERNAL',
      requiresApproval: index % 2 === 0,
      isConfidentialDefault: false,
      autoAssignStrategy: 'ROUND_ROBIN',
      slaProfileId: null,
      policyPackId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    });
    const requestedPageSizes: number[] = [];
    let maximumRowsReturnedByQuery = 0;
    let servicePageCalls = 0;
    const serviceDelegate = {
      findMany: jest.fn(async (query: {
        readonly take: number;
        readonly skip?: number;
        readonly where?: { readonly id?: { readonly gt?: string } };
        readonly select?: Readonly<Record<string, boolean>>;
      }) => {
        requestedPageSizes.push(query.take);
        servicePageCalls += 1;
        const afterId = query.where?.id?.gt;
        const afterIndex =
          afterId === undefined ? 0 : Number(afterId.slice('service-'.length)) + 1;
        const firstIndex = afterIndex + (query.skip ?? 0);
        const endIndex = Math.min(
          syntheticServiceCount,
          firstIndex + query.take,
        );
        const page = Array.from(
          { length: Math.max(0, endIndex - firstIndex) },
          (_, offset) => syntheticServiceAt(firstIndex + offset),
        );
        maximumRowsReturnedByQuery = Math.max(
          maximumRowsReturnedByQuery,
          page.length,
        );
        if (query.select === undefined) return page;
        return page.map((row) =>
          Object.fromEntries(
            Object.entries(query.select ?? {})
              .filter(([, included]) => included)
              .map(([key]) => [key, row[key as keyof SyntheticService]]),
          ),
        );
      }),
    };
    const emptyDelegate = { findMany: jest.fn().mockResolvedValue([]) };
    const transaction = {
      routingRule: emptyDelegate,
      businessHoursCalendar: emptyDelegate,
      slaProfile: emptyDelegate,
      slaRule: emptyDelegate,
      slaEscalationRule: emptyDelegate,
      priorityMatrixRule: emptyDelegate,
      service: serviceDelegate,
      formVersion: emptyDelegate,
      organizationalUnit: emptyDelegate,
      group: emptyDelegate,
      responseTemplate: emptyDelegate,
      playbook: emptyDelegate,
    };
    const prisma = {
      $transaction: jest.fn(
        async (
          work: (client: typeof transaction) => Promise<unknown>,
          options: { readonly isolationLevel?: string },
        ) => {
          expect(options.isolationLevel).toBe('RepeatableRead');
          return work(transaction);
        },
      ),
    };
    const service = new SupportBundleService(
      prisma as never,
      {
        getPublicSettings: jest.fn().mockResolvedValue({}),
        getPrivateSettings: jest.fn().mockResolvedValue({}),
        getSetting: jest.fn().mockResolvedValue(undefined),
      } as never,
      emptyAuditLogService() as never,
      {
        load: jest.fn().mockResolvedValue({
          auditRetentionDays: 90,
          requestLogRetentionDays: 14,
          supportBundleEnabled: true,
          includeConfigSnapshot: true,
          includeRecentLogs: false,
          includeAuditExport: false,
          recentLogsMinutes: 60,
        }),
      } as never,
      { setRetentionDays: jest.fn() } as never,
      {
        acquire: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          release: jest.fn().mockResolvedValue(undefined),
        }),
        consumeRateLimit: jest.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {} as never,
    );

    const archive = await service.createArchive({
      actorUserId: 'synthetic-super-admin',
      requestId: 'synthetic-request',
  scope: ['configuration'],
});
    try {
      expect(archive).not.toHaveProperty('buffer');
      expect(archive.stream).toBeDefined();
      const chunks: Buffer[] = [];
      for await (const chunk of archive.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const zip = await JSZip.loadAsync(Buffer.concat(chunks));
      const serialized = await zip
        .file(supportBundleConfigSnapshotFileName)!
        .async('string');
      const snapshot = JSON.parse(serialized) as {
        readonly catalogStateHash: string;
        readonly catalog: { readonly services: readonly SyntheticService[] };
      };
      const expectedHash = hashSyntheticCatalog(syntheticServiceAt);
      const expectedIds = Array.from(
        { length: syntheticServiceCount },
        (_, index) => syntheticServiceAt(index).id,
      );

      expect(snapshot.catalog.services.map(({ id }) => id)).toEqual(expectedIds);
      expect(snapshot.catalogStateHash).toBe(expectedHash);
      expect(servicePageCalls).toBeGreaterThan(
        Math.ceil(syntheticServiceCount / pageSize),
      );
      expect(Math.max(...requestedPageSizes)).toBe(pageSize);
      expect(maximumRowsReturnedByQuery).toBeLessThanOrEqual(pageSize);
      expect(recordSupportBundleAudit).toHaveBeenCalledTimes(1);
    } finally {
      await archive.cleanup();
    }
  }, 30_000);
});

function hashSyntheticCatalog(
  serviceAt: (index: number) => SyntheticService,
): string {
  const hash = createHash('sha256');
  hash.update('{"forms":[],"services":[');
  for (let index = 0; index < syntheticServiceCount; index += 1) {
    if (index > 0) hash.update(',');
    hash.update(stableJsonStringify(serviceAt(index)));
  }
  hash.update(']}');
  return hash.digest('hex');
}

function emptyAuditLogService() {
  return {
    streamSnapshotExportJson: jest.fn().mockReturnValue(Readable.from([])),
  };
}
