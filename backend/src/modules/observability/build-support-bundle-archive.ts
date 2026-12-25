import archiver from 'archiver';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  supportBundleAuditExportFileName,
  supportBundleConfigSnapshotFileName,
  supportBundleManifestFileName,
  supportBundleRecentLogsFileName,
} from './observability.constants';
import type {
  SupportBundleArchive,
  SupportBundleManifest,
} from './observability.types';

export async function buildSupportBundleArchive(input: {
  readonly generatedAt: Date;
  readonly manifest: SupportBundleManifest;
  readonly configSnapshotJson: Readable | null;
  readonly auditExportJson: Readable | null;
  readonly recentLogsJsonl: Readable | null;
  readonly signal?: AbortSignal;
}): Promise<SupportBundleArchive> {
  throwIfAborted(input.signal);

  const directory = await mkdtemp(path.join(tmpdir(), 'support-bundle-'));
  const archivePath = path.join(
    directory,
    `support-bundle-${formatBundleTimestamp(input.generatedAt)}.zip`,
  );
  const output = createWriteStream(archivePath, { flags: 'wx', mode: 0o600 });
  const zip = archiver('zip', { zlib: { level: 6 } });
  const sourceStreams = [
    input.configSnapshotJson,
    input.auditExportJson,
    input.recentLogsJsonl,
  ].filter((source): source is Readable => source !== null);
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= rm(directory, { force: true, recursive: true });
    return cleanupPromise;
  };

  const closed = new Promise<void>((resolve, reject) => {
    output.once('close', resolve);
    output.once('error', reject);
    zip.once('error', reject);
    zip.on('warning', reject);
    for (const source of sourceStreams) source.once('error', reject);
  });
  void closed.catch(() => undefined);
  const onAbort = (): void => {
    const error = abortError(input.signal);
    for (const source of sourceStreams) source.destroy();
    zip.abort();
    output.destroy(error);
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfAborted(input.signal);
    zip.pipe(output);
    zip.append(`${JSON.stringify(input.manifest, null, 2)}\n`, {
      name: supportBundleManifestFileName,
    });
    if (input.configSnapshotJson !== null) {
      zip.append(input.configSnapshotJson, {
        name: supportBundleConfigSnapshotFileName,
      });
    }
    if (input.auditExportJson !== null) {
      zip.append(input.auditExportJson, { name: supportBundleAuditExportFileName });
    }
    if (input.recentLogsJsonl !== null) {
      zip.append(input.recentLogsJsonl, { name: supportBundleRecentLogsFileName });
    }

    await Promise.all([zip.finalize(), closed]);
    throwIfAborted(input.signal);

    const stream = createReadStream(archivePath, { autoClose: true });
    stream.once('close', () => void cleanup());
    stream.once('error', () => void cleanup());
    return {
      fileName: path.basename(archivePath),
      contentType: 'application/zip',
      stream,
      cleanup,
    };
  } catch (error) {
    zip.abort();
    for (const source of sourceStreams) source.destroy();
    output.destroy();
    await cleanup();
    throw error;
  } finally {
    input.signal?.removeEventListener('abort', onAbort);
  }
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
