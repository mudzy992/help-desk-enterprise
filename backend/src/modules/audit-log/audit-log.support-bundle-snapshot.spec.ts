import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { AuditLogService } from './audit-log.service';
import { auditLogGenesisHash, auditLogSupportBundleSnapshotLimits } from './audit-log.constants';
import {
  AuditLogSupportBundleSnapshotError,
  type AuditLogSupportBundleSnapshotPreflight,
  type AuditLogSupportBundleSnapshotQuery,
} from './audit-log.support-bundle-snapshot.types';
import { computeAuditLogHash } from './compute-audit-log-hash';
import { serializeAuditLogJsonRow, toAuditLogExportRow } from './serialize-audit-log-export';
import type { AuditLogConfiguration, AuditLogRecord } from './audit-log.types';
import type { SupportBundleAuditSelection } from '../observability/support-bundle-audit-policy';

const filter: AuditLogSupportBundleSnapshotQuery = {
  from: new Date('2026-10-01T00:00:00.000Z'),
  until: new Date('2026-10-30T00:00:00.000Z'),
  organizationalUnitIds: null,
  includeGlobalRecords: true,
};

function createRecord(
  index: number,
  input: {
    readonly metadata?: AuditLogRecord['metadata'];
    readonly action?: string;
    readonly redactedAt?: Date | null;
  } = {},
): AuditLogRecord {
  const record = {
    id: `audit-${String(index).padStart(5, '0')}`,
    action: input.action ?? 'support_bundle.export',
    entityType: 'support_bundle',
    entityId: `request-${index}`,
    metadata: input.metadata ?? { result: 'accepted', ordinal: index },
    requestId: `request-${index}`,
    previousHash: auditLogGenesisHash,
    hash: '',
    actorUserId: `actor-${index}`,
    organizationalUnitId: null,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index)),
    hashVersion: 1,
    redactedAt: input.redactedAt ?? null,
  } satisfies AuditLogRecord;
  return {
    ...record,
    hash: computeAuditLogHash({
      previousHash: record.previousHash ?? auditLogGenesisHash,
      action: record.action,
      entityType: record.entityType,
      entityId: record.entityId,
      metadata: record.metadata ?? {},
      actorUserId: record.actorUserId,
      requestId: record.requestId,
      organizationalUnitId: record.organizationalUnitId,
      hashAlgorithm: 'sha256',
    }),
  };
}

function preflightFor(records: readonly AuditLogRecord[]): AuditLogSupportBundleSnapshotPreflight {
  const metadataSizes = records.map((record) => Buffer.byteLength(JSON.stringify(record.metadata)));
  return {
    recordCount: records.length,
    metadataBytes: metadataSizes.reduce((total, size) => total + size, 0),
    largestRecordMetadataBytes: Math.max(0, ...metadataSizes),
  };
}

function createHarness(
  input: {
    readonly records?: readonly AuditLogRecord[];
    readonly preflight?: AuditLogSupportBundleSnapshotPreflight;
    readonly configuration?: Partial<AuditLogConfiguration>;
    readonly units?: readonly { readonly id: string; readonly ouPath: string }[];
  } = {},
) {
  const records = [...(input.records ?? [])].sort(
    (left, right) =>
      left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id),
  );
  const pageSizes: number[] = [];
  const repository = {
    listOrganizationalUnits: jest.fn().mockResolvedValue(input.units ?? []),
    findSupportBundleSnapshotPreflight: jest
      .fn()
      .mockResolvedValue(input.preflight ?? preflightFor(records)),
    listSupportBundleSnapshotPage: jest.fn(
      async (request: {
        readonly after: { readonly createdAt: Date; readonly id: string } | null;
        readonly take: number;
      }) => {
        pageSizes.push(request.take);
        const candidates = records.filter((record) =>
          request.after === null
            ? true
            : record.createdAt > request.after.createdAt ||
              (record.createdAt.getTime() === request.after.createdAt.getTime() &&
                record.id > request.after.id),
        );
        return candidates.slice(0, request.take);
      },
    ),
  };
  const configuration: AuditLogConfiguration = {
    exportEnabled: true,
    allowedFormats: ['json'],
    tamperEvidentEnabled: true,
    hashAlgorithm: 'sha256',
    ...input.configuration,
  };
  const configurationLoader = {
    load: jest.fn().mockResolvedValue(configuration),
  };
  const service = new AuditLogService(
    {} as never,
    repository as never,
    configurationLoader as never,
    {} as never,
  );
  return { service, repository, configurationLoader, pageSizes };
}

async function streamToString(stream: Readable): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  }
  return chunks.join('');
}

describe('AuditLogService bounded support-bundle audit snapshot (W9.20)', () => {
  it('resolves inclusive date-only windows to exact OU descendants plus global rows', async () => {
    const { service, repository } = createHarness({
      units: [
        { id: 'north', ouPath: '/north' },
        { id: 'north-child', ouPath: '/north/child' },
        { id: 'north-sibling', ouPath: '/north-east' },
        { id: 'south', ouPath: '/south' },
      ],
    });
    const selection: SupportBundleAuditSelection = {
      fromDate: '2026-10-01',
      throughDate: '2026-10-29',
      organizationalUnitId: 'north',
    };

    await expect(
      service.resolveSupportBundleSnapshotQuery(selection, {} as never),
    ).resolves.toEqual({
      from: new Date('2026-10-01T00:00:00.000Z'),
      until: new Date('2026-10-30T00:00:00.000Z'),
      organizationalUnitIds: ['north', 'north-child'],
      includeGlobalRecords: true,
    });
    expect(repository.listOrganizationalUnits).toHaveBeenCalledWith(expect.anything());
  });

  it('maps all-unit selection to every OU and global record without a catalogue lookup', async () => {
    const { service, repository } = createHarness();

    await expect(
      service.resolveSupportBundleSnapshotQuery(
        {
          fromDate: '2026-10-01',
          throughDate: '2026-10-29',
          organizationalUnitId: null,
        },
        {} as never,
      ),
    ).resolves.toEqual({
      from: new Date('2026-10-01T00:00:00.000Z'),
      until: new Date('2026-10-30T00:00:00.000Z'),
      organizationalUnitIds: null,
      includeGlobalRecords: true,
    });
    expect(repository.listOrganizationalUnits).not.toHaveBeenCalled();
  });

  it('rejects a selected OU that no longer exists in the transaction snapshot', async () => {
    const { service } = createHarness({ units: [] });

    await expect(
      service.resolveSupportBundleSnapshotQuery(
        {
          fromDate: '2026-10-01',
          throughDate: '2026-10-29',
          organizationalUnitId: 'deleted-ou',
        },
        {} as never,
      ),
    ).rejects.toBeInstanceOf(AuditLogSupportBundleSnapshotError);
  });

  it('hashes and streams the exact redacted export bytes, with explicit filtered-chain disclosure', async () => {
    const records = Array.from({ length: 201 }, (_, index) =>
      createRecord(index, {
        metadata: {
          result: 'accepted',
          email: `audit-${index}@example.test`,
          ordinal: index,
        },
      }),
    );
    const { service, pageSizes } = createHarness({ records });

    const summary = await service.prepareSupportBundleSnapshot(filter, {} as never);
    const expectedBytes = `[${records
      .map((record) => serializeAuditLogJsonRow(toAuditLogExportRow(record)))
      .join(',')}]\n`;

    expect(summary).toEqual({
      recordCount: records.length,
      serializedBytes: Buffer.byteLength(expectedBytes),
      sha256: createHash('sha256').update(expectedBytes).digest('hex'),
      integrity: {
        status: 'verified',
        verification: 'selected-record-hashes',
        chainContinuity: 'not-verified-for-filtered-snapshot',
        checkedRecordCount: records.length,
        sealedRecordCount: 0,
      },
    });
    expect(Math.max(...pageSizes)).toBe(auditLogSupportBundleSnapshotLimits.pageSize);

    const streamed = await streamToString(
      service.streamSupportBundleSnapshotJson(filter, summary, {} as never),
    );
    expect(streamed).toBe(expectedBytes);
  });

  it('distinguishes disabled verification from a selected legacy row that is sealed', async () => {
    const redactedLegacyRecord = createRecord(0, {
      redactedAt: new Date('2026-10-02T00:00:00.000Z'),
    });
    const disabled = createHarness({
      records: [redactedLegacyRecord],
      configuration: { tamperEvidentEnabled: false },
    });
    await expect(
      disabled.service.prepareSupportBundleSnapshot(filter, {} as never),
    ).resolves.toMatchObject({
      recordCount: 1,
      integrity: {
        status: 'disabled',
        checkedRecordCount: 0,
        sealedRecordCount: 0,
      },
    });

    const partial = createHarness({ records: [redactedLegacyRecord] });
    await expect(
      partial.service.prepareSupportBundleSnapshot(filter, {} as never),
    ).resolves.toMatchObject({
      recordCount: 1,
      integrity: {
        status: 'partial',
        checkedRecordCount: 0,
        sealedRecordCount: 1,
        chainContinuity: 'not-verified-for-filtered-snapshot',
      },
    });
  });

  it.each([
    {
      name: 'record count',
      preflight: {
        recordCount: auditLogSupportBundleSnapshotLimits.maximumRecords + 1,
        metadataBytes: 0,
        largestRecordMetadataBytes: 0,
      },
    },
    {
      name: 'aggregate raw metadata bytes',
      preflight: {
        recordCount: 0,
        metadataBytes: auditLogSupportBundleSnapshotLimits.maximumMetadataBytes + 1,
        largestRecordMetadataBytes: 0,
      },
    },
    {
      name: 'per-record raw metadata bytes',
      preflight: {
        recordCount: 0,
        metadataBytes: 1,
        largestRecordMetadataBytes:
          auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes + 1,
      },
    },
  ])('rejects preflight $name overflow before loading pages', async ({ preflight }) => {
    const { service, repository } = createHarness({ preflight });

    await expect(service.prepareSupportBundleSnapshot(filter, {} as never)).rejects.toMatchObject({
      code: 'SIZE_LIMIT_EXCEEDED',
    });
    expect(repository.listSupportBundleSnapshotPage).not.toHaveBeenCalled();
  });

  it('enforces aggregate metadata bytes after redaction, not just the database preflight size', async () => {
    const metadata = Array.from({ length: 10_000 }, () => ({ userId: 'x' }));
    const records = Array.from({ length: 20 }, (_, index) => createRecord(index, { metadata }));
    const rawMetadataBytes = records.reduce(
      (total, record) => total + Buffer.byteLength(JSON.stringify(record.metadata)),
      0,
    );
    const largestRawMetadataBytes = Buffer.byteLength(JSON.stringify(metadata));
    expect(rawMetadataBytes).toBeLessThan(auditLogSupportBundleSnapshotLimits.maximumMetadataBytes);
    expect(largestRawMetadataBytes).toBeLessThan(
      auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes,
    );
    const { service } = createHarness({
      records,
      preflight: {
        recordCount: records.length,
        metadataBytes: rawMetadataBytes,
        largestRecordMetadataBytes: largestRawMetadataBytes,
      },
      configuration: { tamperEvidentEnabled: false },
    });

    await expect(service.prepareSupportBundleSnapshot(filter, {} as never)).rejects.toMatchObject({
      code: 'SIZE_LIMIT_EXCEEDED',
    });
  });

  it('enforces the per-record metadata ceiling again after redaction expands the JSON value', async () => {
    const metadata = Array.from({ length: 12_000 }, () => ({ userId: 'x' }));
    const record = createRecord(0, { metadata });
    const rawMetadataBytes = Buffer.byteLength(JSON.stringify(record.metadata));
    const redactedMetadataBytes = Buffer.byteLength(
      JSON.stringify(metadata.map(() => ({ userId: '[redacted]' }))),
    );
    expect(rawMetadataBytes).toBeLessThan(
      auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes,
    );
    expect(redactedMetadataBytes).toBeGreaterThan(
      auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes,
    );
    const { service } = createHarness({
      records: [record],
      preflight: {
        recordCount: 1,
        metadataBytes: rawMetadataBytes,
        largestRecordMetadataBytes: rawMetadataBytes,
      },
      configuration: { tamperEvidentEnabled: false },
    });

    await expect(service.prepareSupportBundleSnapshot(filter, {} as never)).rejects.toMatchObject({
      code: 'SIZE_LIMIT_EXCEEDED',
    });
  });

  it('rejects a serialized redacted audit part above the exact byte ceiling', async () => {
    const record = createRecord(0, {
      action: 'a'.repeat(auditLogSupportBundleSnapshotLimits.maximumSerializedBytes + 1),
    });
    const { service } = createHarness({
      records: [record],
      preflight: {
        recordCount: 1,
        metadataBytes: Buffer.byteLength(JSON.stringify(record.metadata)),
        largestRecordMetadataBytes: Buffer.byteLength(JSON.stringify(record.metadata)),
      },
      configuration: { tamperEvidentEnabled: false },
    });

    await expect(service.prepareSupportBundleSnapshot(filter, {} as never)).rejects.toMatchObject({
      code: 'SIZE_LIMIT_EXCEEDED',
    });
  });

  it('fails closed on unknown or unverifiable stored audit hash versions', async () => {
    const record = createRecord(0);
    const unknownHashVersion = createHarness({
      records: [{ ...record, hashVersion: 99 }],
    });
    await expect(
      unknownHashVersion.service.prepareSupportBundleSnapshot(filter, {} as never),
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' });

    const throwingVerifier = createHarness({
      records: [record],
      configuration: { hashAlgorithm: 'unsupported' as never },
    });
    await expect(
      throwingVerifier.service.prepareSupportBundleSnapshot(filter, {} as never),
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' });
  });
});
