import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildSupportBundleArchive } from './build-support-bundle-archive';
import { createSupportBundleManifest } from './create-support-bundle-manifest';
import {
  observabilityErrorCodes,
  supportBundleAuditExportFileName,
  supportBundleConfigSnapshotFileName,
  supportBundleManifestFileName,
  supportBundleRecentLogsFileName,
} from './observability.constants';
import type { SupportBundleConfiguration } from './observability.types';

const generatedAt = new Date('2026-09-14T10:00:00.000Z');
const emptyAuditExport = {
  recordCount: 0,
  serializedBytes: 3,
  sha256: createHash('sha256').update('[]\n').digest('hex'),
  integrity: {
    status: 'verified',
    verification: 'selected-record-hashes',
    chainContinuity: 'not-verified-for-filtered-snapshot',
    checkedRecordCount: 0,
    sealedRecordCount: 0,
  },
  selection: {
    fromDate: '2026-09-01',
    throughDate: '2026-09-14',
    organizationalUnitId: null,
  },
} as const;

function configuration(
  overrides: Partial<SupportBundleConfiguration> = {},
): SupportBundleConfiguration {
  return {
    auditRetentionDays: 90,
    requestLogRetentionDays: 14,
    supportBundleEnabled: true,
    includeConfigSnapshot: true,
    includeRecentLogs: true,
    includeAuditExport: true,
    recentLogsMinutes: 60,
    ...overrides,
  };
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('buildSupportBundleArchive', () => {
  it('streams only the parts allowed by flags into the completed ZIP', async () => {
    const allOn = await buildSupportBundleArchive({
      generatedAt,
      manifest: createSupportBundleManifest({
        generatedAt,
        requestId: 'req-1',
        actorUserId: 'super-1',
        configuration: configuration(),
        parts: [
          supportBundleManifestFileName,
          supportBundleConfigSnapshotFileName,
          supportBundleAuditExportFileName,
          supportBundleRecentLogsFileName,
        ],
        auditExport: emptyAuditExport,
      }),
      configSnapshotJson: Readable.from(['{}\n']),
      auditExportJson: Readable.from(['[]\n']),
      recentLogsJsonl: Readable.from(['{"message":"hi"}\n']),
    });
    try {
      const zip = await JSZip.loadAsync(await streamToBuffer(allOn.stream));
      expect(Object.keys(zip.files)).toEqual(
        expect.arrayContaining([
          supportBundleManifestFileName,
          supportBundleConfigSnapshotFileName,
          supportBundleAuditExportFileName,
          supportBundleRecentLogsFileName,
        ]),
      );
      await expect(zip.file(supportBundleConfigSnapshotFileName)!.async('string')).resolves.toBe(
        '{}\n',
      );
      await expect(zip.file(supportBundleAuditExportFileName)!.async('string')).resolves.toBe(
        '[]\n',
      );
      await expect(zip.file(supportBundleRecentLogsFileName)!.async('string')).resolves.toBe(
        '{"message":"hi"}\n',
      );
      expect(allOn).not.toHaveProperty('buffer');
      expect(allOn.stream).toBeInstanceOf(Readable);
    } finally {
      await allOn.cleanup();
    }

    const flagsOff = await buildSupportBundleArchive({
      generatedAt,
      manifest: createSupportBundleManifest({
        generatedAt,
        requestId: 'req-1',
        actorUserId: 'super-1',
        configuration: configuration({
          includeConfigSnapshot: false,
          includeRecentLogs: false,
          includeAuditExport: false,
        }),
        parts: [supportBundleManifestFileName],
      }),
      configSnapshotJson: null,
      auditExportJson: null,
      recentLogsJsonl: null,
    });
    try {
      const zip = await JSZip.loadAsync(await streamToBuffer(flagsOff.stream));
      expect(Object.keys(zip.files)).toEqual([supportBundleManifestFileName]);
    } finally {
      await flagsOff.cleanup();
    }
  });

  it('keeps concurrent archive streams isolated', async () => {
    const createArchive = (requestId: string, config: string) =>
      buildSupportBundleArchive({
        generatedAt,
        manifest: createSupportBundleManifest({
          generatedAt,
          requestId,
          actorUserId: 'super-1',
          configuration: configuration({
            includeAuditExport: false,
            includeRecentLogs: false,
          }),
          parts: [supportBundleManifestFileName, supportBundleConfigSnapshotFileName],
        }),
        configSnapshotJson: Readable.from([config]),
        auditExportJson: null,
        recentLogsJsonl: null,
      });
    const [first, second] = await Promise.all([
      createArchive('first-request', 'first content'),
      createArchive('second-request', 'second content'),
    ]);
    try {
      const [firstZip, secondZip] = await Promise.all([
        JSZip.loadAsync(await streamToBuffer(first.stream)),
        JSZip.loadAsync(await streamToBuffer(second.stream)),
      ]);
      await expect(
        firstZip.file(supportBundleConfigSnapshotFileName)!.async('string'),
      ).resolves.toBe('first content');
      await expect(
        secondZip.file(supportBundleConfigSnapshotFileName)!.async('string'),
      ).resolves.toBe('second content');
    } finally {
      await Promise.all([first.cleanup(), second.cleanup()]);
    }
  });

  it('destroys source streams and removes the partial archive on disconnect', async () => {
    const controller = new AbortController();
    let markFirstChunk!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      markFirstChunk = resolve;
    });
    const abortPromise = new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    const source = Readable.from(
      (async function* (): AsyncGenerator<string> {
        yield 'partial content';
        await abortPromise;
        yield 'unreachable';
      })(),
      { objectMode: false },
    );
    source.once('data', markFirstChunk);
    const temporaryRootDirectory = await mkdtemp(
      path.join(tmpdir(), 'w916-support-bundle-abort-test-'),
    );
    try {
      const pending = buildSupportBundleArchive({
        generatedAt,
        manifest: createSupportBundleManifest({
          generatedAt,
          requestId: 'disconnected-request',
          actorUserId: 'super-1',
          configuration: configuration({
            includeAuditExport: false,
            includeRecentLogs: false,
          }),
          parts: [supportBundleManifestFileName, supportBundleConfigSnapshotFileName],
        }),
        configSnapshotJson: source,
        auditExportJson: null,
        recentLogsJsonl: null,
        signal: controller.signal,
        temporaryRootDirectory,
      });

      await firstChunk;
      controller.abort(new Error('client disconnected'));

      await expect(pending).rejects.toThrow('client disconnected');
      expect(source.destroyed).toBe(true);
      await expect(readdir(temporaryRootDirectory)).resolves.toEqual([]);
    } finally {
      await rm(temporaryRootDirectory, { force: true, recursive: true });
    }
  });

  it('rejects any archive entry outside the explicit content allowlist', async () => {
    const manifest = createSupportBundleManifest({
      generatedAt,
      requestId: 'unallowlisted-request',
      actorUserId: 'super-1',
      configuration: configuration({ includeAuditExport: false, includeRecentLogs: false }),
      parts: [supportBundleManifestFileName, 'credentials.env'],
    });
    await expect(
      buildSupportBundleArchive({
        generatedAt,
        manifest,
        configSnapshotJson: null,
        auditExportJson: null,
        recentLogsJsonl: null,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.invalidConfiguration });
  });

  it('rejects audit bytes that do not match the manifest integrity summary', async () => {
    const manifest = createSupportBundleManifest({
      generatedAt,
      requestId: 'audit-digest-mismatch',
      actorUserId: 'super-1',
      configuration: configuration({ includeConfigSnapshot: false, includeRecentLogs: false }),
      parts: [supportBundleManifestFileName, supportBundleAuditExportFileName],
      auditExport: emptyAuditExport,
    });
    await expect(
      buildSupportBundleArchive({
        generatedAt,
        manifest,
        configSnapshotJson: null,
        auditExportJson: Readable.from(['[{}]\n']),
        recentLogsJsonl: null,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.auditSnapshotChanged });
  });

  it('fails closed on per-part, aggregate source, and compressed archive byte limits', async () => {
    const manifest = createSupportBundleManifest({
      generatedAt,
      requestId: 'bounded-request',
      actorUserId: 'super-1',
      configuration: configuration(),
      parts: [supportBundleManifestFileName, supportBundleConfigSnapshotFileName],
    });
    const common = {
      generatedAt,
      manifest,
      auditExportJson: null,
      recentLogsJsonl: null,
    };

    const oversizedPart = Readable.from(['x'.repeat(11)]);
    await expect(
      buildSupportBundleArchive({
        ...common,
        configSnapshotJson: oversizedPart,
        limits: {
          maximumArchiveBytes: 10_000,
          maximumSourcePartBytes: 10,
          maximumTotalSourceBytes: 10_000,
        },
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.sizeLimitExceeded });
    expect(oversizedPart.destroyed).toBe(true);

    await expect(
      buildSupportBundleArchive({
        ...common,
        manifest: createSupportBundleManifest({
          generatedAt,
          requestId: 'bounded-request',
          actorUserId: 'super-1',
          configuration: configuration({ includeAuditExport: true }),
          parts: [
            supportBundleManifestFileName,
            supportBundleConfigSnapshotFileName,
            supportBundleAuditExportFileName,
          ],
          auditExport: emptyAuditExport,
        }),
        configSnapshotJson: Readable.from(['a'.repeat(600)]),
        auditExportJson: Readable.from(['b'.repeat(600)]),
        limits: {
          maximumArchiveBytes: 10_000,
          maximumSourcePartBytes: 700,
          maximumTotalSourceBytes: 1_000,
        },
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.sizeLimitExceeded });

    const temporaryRootDirectory = await mkdtemp(
      path.join(tmpdir(), 'w916-support-bundle-limit-test-'),
    );
    try {
      await expect(
        buildSupportBundleArchive({
          ...common,
          configSnapshotJson: Readable.from(['small input']),
          temporaryRootDirectory,
          limits: {
            maximumArchiveBytes: 1,
            maximumSourcePartBytes: 1_000,
            maximumTotalSourceBytes: 2_000,
          },
        }),
      ).rejects.toMatchObject({ code: observabilityErrorCodes.sizeLimitExceeded });
      await expect(readdir(temporaryRootDirectory)).resolves.toEqual([]);
    } finally {
      await rm(temporaryRootDirectory, { force: true, recursive: true });
    }
  });
});
