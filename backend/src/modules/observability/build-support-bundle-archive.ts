import archiver from 'archiver';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { auditLogSupportBundleSnapshotLimits } from '../audit-log/audit-log.constants';
import {
  observabilityErrorCodes,
  supportBundleAuditExportFileName,
  supportBundleConfigSnapshotFileName,
  supportBundleManifestFileName,
  supportBundleRecentLogsFileName,
} from './observability.constants';
import { ObservabilityError } from './observability.error';
import { isCanonicalSupportBundleAuditSelection } from './support-bundle-audit-policy';
import {
  isAllowedSupportBundleEntry,
  normalizeSupportBundleExportScope,
} from './support-bundle-export-policy';
import {
  supportBundleGenerationLimits,
  type SupportBundleArchiveLimits,
} from './support-bundle.limits';
import type { AuditLogSupportBundleSnapshotSummary } from '../audit-log/audit-log.support-bundle-snapshot.types';
import type { SupportBundleArchive, SupportBundleManifest } from './observability.types';

type ArchiveSource = {
  readonly stream: Readable;
  readonly name: string;
};

type LimitedSource = {
  readonly source: Readable;
  readonly stream: Transform;
};

export async function buildSupportBundleArchive(input: {
  readonly generatedAt: Date;
  readonly manifest: SupportBundleManifest;
  readonly configSnapshotJson: Readable | null;
  readonly auditExportJson: Readable | null;
  readonly recentLogsJsonl: Readable | null;
  readonly signal?: AbortSignal;
  /** Test seam; production uses the OS temporary directory and immutable hard limits. */
  readonly temporaryRootDirectory?: string;
  readonly limits?: SupportBundleArchiveLimits;
}): Promise<SupportBundleArchive> {
  throwIfAborted(input.signal);

  const limits = input.limits ?? supportBundleGenerationLimits;
  const manifestJson = `${JSON.stringify(input.manifest, null, 2)}\n`;
  const sourceBudget = { bytes: Buffer.byteLength(manifestJson) };
  if (sourceBudget.bytes > limits.maximumTotalSourceBytes) {
    throw new ObservabilityError(observabilityErrorCodes.sizeLimitExceeded);
  }

  const sources: ArchiveSource[] = [
    input.configSnapshotJson === null
      ? null
      : { stream: input.configSnapshotJson, name: supportBundleConfigSnapshotFileName },
    input.auditExportJson === null
      ? null
      : { stream: input.auditExportJson, name: supportBundleAuditExportFileName },
    input.recentLogsJsonl === null
      ? null
      : { stream: input.recentLogsJsonl, name: supportBundleRecentLogsFileName },
  ].filter((source): source is ArchiveSource => source !== null);
  const actualEntries = [supportBundleManifestFileName, ...sources.map(({ name }) => name)];
  const manifestScope =
    input.manifest.scope === undefined
      ? undefined
      : normalizeSupportBundleExportScope(input.manifest.scope);
  const scopeEntries =
    manifestScope === undefined || manifestScope === null
      ? null
      : [
          supportBundleManifestFileName,
          ...(manifestScope.includes('configuration') ? [supportBundleConfigSnapshotFileName] : []),
          ...(manifestScope.includes('audit') ? [supportBundleAuditExportFileName] : []),
          ...(manifestScope.includes('recent-logs') ? [supportBundleRecentLogsFileName] : []),
        ];
  const includesAuditExport = actualEntries.includes(supportBundleAuditExportFileName);
  const auditExport = input.manifest.auditExport ?? null;
  const auditSummaryIsValid = validateAuditSummary(auditExport);
  if (
    actualEntries.some((name) => !isAllowedSupportBundleEntry(name)) ||
    includesAuditExport !== (auditExport !== null) ||
    (auditExport !== null && !auditSummaryIsValid) ||
    input.manifest.parts.length !== actualEntries.length ||
    actualEntries.some((name, index) => input.manifest.parts[index] !== name) ||
    (input.manifest.scope !== undefined &&
      (scopeEntries === null ||
        scopeEntries.length !== actualEntries.length ||
        scopeEntries.some((name, index) => actualEntries[index] !== name)))
  ) {
    throw new ObservabilityError(observabilityErrorCodes.invalidConfiguration);
  }
  const limitedSources = sources.map((source) =>
    createLimitedSource(
      source,
      sourceBudget,
      limits,
      source.name === supportBundleAuditExportFileName
        ? auditLogSupportBundleSnapshotLimits.maximumSerializedBytes
        : null,
      source.name === supportBundleAuditExportFileName ? auditExport : null,
    ),
  );

  const directory = await mkdtemp(
    path.join(input.temporaryRootDirectory ?? tmpdir(), 'support-bundle-'),
  );
  const archivePath = path.join(
    directory,
    `support-bundle-${formatBundleTimestamp(input.generatedAt)}.zip`,
  );
  const output = createWriteStream(archivePath, { flags: 'wx', mode: 0o600 });
  const zip = archiver('zip', { zlib: { level: 6 } });
  const archiveByteLimiter = createByteLimitTransform(limits.maximumArchiveBytes);
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= rm(directory, { force: true, recursive: true });
    return cleanupPromise;
  };

  let rejectSourceFailure!: (error: Error) => void;
  const sourceFailure = new Promise<never>((_resolve, reject) => {
    rejectSourceFailure = reject;
  });
  void sourceFailure.catch(() => undefined);
  const failOnStreamError = (error: Error): void => rejectSourceFailure(error);
  const observedStreams = limitedSources.flatMap(({ source, stream }) => [source, stream]);
  for (const stream of observedStreams) stream.once('error', failOnStreamError);
  for (const { source, stream } of limitedSources) source.pipe(stream);

  const failOnWarning = (warning: Error): void => rejectSourceFailure(warning);
  zip.on('warning', failOnWarning);
  const archiveWrite = pipeline(zip, archiveByteLimiter, output);
  void archiveWrite.catch(() => undefined);
  const onAbort = (): void => {
    const error = abortError(input.signal);
    for (const { source, stream } of limitedSources) {
      if (!source.destroyed) source.destroy();
      if (!stream.destroyed) stream.destroy();
    }
    zip.abort();
    if (!archiveByteLimiter.destroyed) archiveByteLimiter.destroy(error);
    if (!output.destroyed) output.destroy(error);
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfAborted(input.signal);
    zip.append(manifestJson, { name: supportBundleManifestFileName });
    for (const { stream, name } of limitedSources.map((item, index) => ({
      stream: item.stream,
      name: sources[index]!.name,
    }))) {
      zip.append(stream, { name });
    }

    await Promise.race([Promise.all([zip.finalize(), archiveWrite]), sourceFailure]);
    throwIfAborted(input.signal);

    const stream = createReadStream(archivePath, { autoClose: true });
    stream.once('close', () => void cleanup().catch(() => undefined));
    stream.once('error', () => void cleanup().catch(() => undefined));
    return {
      fileName: path.basename(archivePath),
      contentType: 'application/zip',
      stream,
      cleanup,
    };
  } catch (error) {
    zip.abort();
    for (const { source, stream } of limitedSources) {
      if (!source.destroyed) source.destroy();
      if (!stream.destroyed) stream.destroy();
    }
    if (!archiveByteLimiter.destroyed) archiveByteLimiter.destroy();
    if (!output.destroyed) output.destroy();
    await archiveWrite.catch(() => undefined);
    await cleanup();
    throw error;
  } finally {
    input.signal?.removeEventListener('abort', onAbort);
    zip.removeListener('warning', failOnWarning);
    for (const stream of observedStreams) {
      stream.removeListener('error', failOnStreamError);
    }
  }
}

function createLimitedSource(
  source: ArchiveSource,
  budget: { bytes: number },
  limits: SupportBundleArchiveLimits,
  maximumBytes: number | null = null,
  expectedAuditSummary: AuditLogSupportBundleSnapshotSummary | null = null,
): LimitedSource {
  let partBytes = 0;
  const digest = expectedAuditSummary === null ? null : createHash('sha256');
  const stream = new Transform({
    transform(chunk: unknown, encoding, callback) {
      const byteLength = chunkByteLength(chunk, encoding);
      if (
        partBytes + byteLength > limits.maximumSourcePartBytes ||
        (maximumBytes !== null && partBytes + byteLength > maximumBytes) ||
        budget.bytes + byteLength > limits.maximumTotalSourceBytes
      ) {
        callback(new ObservabilityError(observabilityErrorCodes.sizeLimitExceeded));
        return;
      }
      partBytes += byteLength;
      budget.bytes += byteLength;
      if (digest !== null) {
        digest.update(
          typeof chunk === 'string'
            ? Buffer.from(chunk, encoding)
            : Buffer.from(chunk as Uint8Array),
        );
      }
      callback(null, chunk as Buffer | string | Uint8Array);
    },
    flush(callback) {
      if (
        expectedAuditSummary !== null &&
        (partBytes !== expectedAuditSummary.serializedBytes ||
          digest?.digest('hex') !== expectedAuditSummary.sha256)
      ) {
        callback(new ObservabilityError(observabilityErrorCodes.auditSnapshotChanged));
        return;
      }
      callback();
    },
  });
  return { source: source.stream, stream };
}

function createByteLimitTransform(maximumBytes: number): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: unknown, encoding, callback) {
      const byteLength = chunkByteLength(chunk, encoding);
      if (bytes + byteLength > maximumBytes) {
        callback(new ObservabilityError(observabilityErrorCodes.sizeLimitExceeded));
        return;
      }
      bytes += byteLength;
      callback(null, chunk as Buffer | string | Uint8Array);
    },
  });
}

function chunkByteLength(chunk: unknown, encoding: BufferEncoding): number {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, encoding);
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) return chunk.byteLength;
  throw new TypeError('Support bundle archive streams must emit byte chunks');
}

function validateAuditSummary(value: SupportBundleManifest['auditExport']): boolean {
  if (value === null) return true;
  if (
    !isCanonicalSupportBundleAuditSelection(value.selection) ||
    !Number.isSafeInteger(value.recordCount) ||
    value.recordCount < 0 ||
    value.recordCount > auditLogSupportBundleSnapshotLimits.maximumRecords ||
    !Number.isSafeInteger(value.serializedBytes) ||
    value.serializedBytes < 3 ||
    value.serializedBytes > auditLogSupportBundleSnapshotLimits.maximumSerializedBytes ||
    !/^[a-f0-9]{64}$/u.test(value.sha256) ||
    !['verified', 'partial', 'disabled'].includes(value.integrity.status) ||
    value.integrity.verification !== 'selected-record-hashes' ||
    value.integrity.chainContinuity !== 'not-verified-for-filtered-snapshot' ||
    !Number.isSafeInteger(value.integrity.checkedRecordCount) ||
    !Number.isSafeInteger(value.integrity.sealedRecordCount) ||
    value.integrity.checkedRecordCount < 0 ||
    value.integrity.sealedRecordCount < 0 ||
    (value.integrity.status === 'disabled'
      ? value.integrity.checkedRecordCount !== 0 || value.integrity.sealedRecordCount !== 0
      : value.integrity.checkedRecordCount + value.integrity.sealedRecordCount !==
        value.recordCount) ||
    (value.integrity.status === 'partial' && value.integrity.sealedRecordCount === 0) ||
    (value.integrity.status === 'verified' && value.integrity.sealedRecordCount !== 0)
  ) {
    return false;
  }
  return true;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

function abortError(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error('Support bundle generation was cancelled');
}

function formatBundleTimestamp(value: Date): string {
  return value.toISOString().replaceAll(/[:.]/g, '-');
}
