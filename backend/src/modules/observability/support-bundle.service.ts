import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { AuditLogService } from '../audit-log/audit-log.service';
import { mergeSettingRecords } from '../config-versioning/serialize-config-snapshot';
import { SettingsService } from '../settings/settings.service';
import type { SettingValue } from '../settings/settings.types';
import { ObservabilityConfigurationLoader } from './observability-configuration.loader';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import { buildSupportBundleArchive } from './build-support-bundle-archive';
import { serializeSupportBundleRecentLogLine } from './serialize-support-bundle-recent-log';
import { createSupportBundleConfigSnapshotStream } from './stream-support-bundle-config-snapshot';
import {
  createSupportBundleManifest,
  listSupportBundleParts,
} from './create-support-bundle-manifest';
import { recordSupportBundleAudit } from './record-support-bundle-audit';
import { SupportBundleAdmissionControl } from './support-bundle-admission-control';
import { supportBundleGenerationLimits } from './support-bundle.limits';
import type {
  SupportBundleArchive,
  SupportBundleConfiguration,
} from './observability.types';

@Injectable()
export class SupportBundleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settingsService: SettingsService,
    private readonly auditLogService: AuditLogService,
    private readonly configurationLoader: ObservabilityConfigurationLoader,
    private readonly requestLogStore: RecentRequestLogStore,
    private readonly admissionControl: SupportBundleAdmissionControl,
  ) {}

  async createArchive(input: {
    readonly actorUserId: string;
    readonly requestId: string;
    readonly signal?: AbortSignal;
  }): Promise<SupportBundleArchive> {
    const startedAt = performance.now();
    const operationController = new AbortController();
    const abortOperation = (reason: unknown): void => {
      if (operationController.signal.aborted) return;
      operationController.abort(
        reason instanceof Error
          ? reason
          : new Error('Support bundle generation was cancelled'),
      );
    };
    const onInputAbort = (): void => abortOperation(input.signal?.reason);
    if (input.signal?.aborted) onInputAbort();
    else input.signal?.addEventListener('abort', onInputAbort, { once: true });
    const timeout = setTimeout(
      () =>
        abortOperation(
          new ObservabilityError(observabilityErrorCodes.timedOut),
        ),
      supportBundleGenerationLimits.maximumDurationMs,
    );
    timeout.unref();

    let lease: Awaited<ReturnType<SupportBundleAdmissionControl['acquire']>> | null =
      null;
    let archive: SupportBundleArchive | null = null;
    let cleanupPromise: Promise<void> | null = null;
    let onLeaseAbort: (() => void) | null = null;
    let onOperationAbort: (() => void) | null = null;
    const detachListeners = (): void => {
      input.signal?.removeEventListener('abort', onInputAbort);
      if (lease !== null && onLeaseAbort !== null) {
        lease.signal.removeEventListener('abort', onLeaseAbort);
      }
      if (onOperationAbort !== null) {
        operationController.signal.removeEventListener('abort', onOperationAbort);
      }
      clearTimeout(timeout);
    };
    const cleanup = (): Promise<void> => {
      if (cleanupPromise !== null) return cleanupPromise;
      cleanupPromise = (async () => {
        detachListeners();
        try {
          if (archive !== null) await archive.cleanup();
        } finally {
          if (lease !== null) await lease.release();
        }
      })();
      return cleanupPromise;
    };

    try {
      throwIfAborted(operationController.signal);
      // The lease comes before even configuration reads, so overlapping
      // requests cannot fan out settings queries. Frequency quota is consumed
      // after the enabled flag check but before spool, snapshot, or export work.
      lease = await this.admissionControl.acquire();
      onLeaseAbort = (): void => abortOperation(lease?.signal.reason);
      lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
      if (lease.signal.aborted) onLeaseAbort();
      throwIfAborted(operationController.signal);

      const configuration = await awaitWithAbort(
        this.configurationLoader.load(),
        operationController.signal,
      );
      if (!configuration.supportBundleEnabled) {
        throw new ObservabilityError(observabilityErrorCodes.disabled);
      }
      throwIfAborted(operationController.signal);
      await awaitWithAbort(
        this.admissionControl.consumeRateLimit(input.actorUserId),
        operationController.signal,
      );
      throwIfAborted(operationController.signal);

      this.requestLogStore.setRetentionDays(
        configuration.requestLogRetentionDays,
      );
      if (configuration.includeRecentLogs) {
        await awaitWithAbort(
          this.requestLogStore.prepareSnapshot(),
          operationController.signal,
        );
      }
      throwIfAborted(operationController.signal);

      const generatedAt = new Date();
      const parts = listSupportBundleParts({
        includeConfigSnapshot: configuration.includeConfigSnapshot,
        includeAuditExport: configuration.includeAuditExport,
        includeRecentLogs: configuration.includeRecentLogs,
      });
      const settings = configuration.includeConfigSnapshot
        ? await awaitWithAbort(
            this.readSettingsSnapshot(),
            operationController.signal,
          )
        : null;
      throwIfAborted(operationController.signal);

      const transactionTimeoutMs = Math.max(
        1,
        supportBundleGenerationLimits.maximumDurationMs -
          (performance.now() - startedAt),
      );
      throwIfAborted(operationController.signal);
      const transactionResult = this.prisma.$transaction(
        async (transaction) => {
          throwIfAborted(operationController.signal);
          const configSnapshotJson =
            settings === null
              ? null
              : createSupportBundleConfigSnapshotStream({
                  prisma: transaction,
                  settings,
                  capturedAt: generatedAt,
                  signal: operationController.signal,
                });
          const auditExportJson = configuration.includeAuditExport
            ? this.auditLogService.streamSnapshotExportJson(
                transaction,
                operationController.signal,
              )
            : null;
          const recentLogsJsonl = configuration.includeRecentLogs
            ? this.streamRecentLogs(
                configuration,
                generatedAt,
                transaction,
                operationController.signal,
              )
            : null;

          const result = await buildSupportBundleArchive({
            generatedAt,
            manifest: createSupportBundleManifest({
              generatedAt,
              requestId: input.requestId,
              actorUserId: input.actorUserId,
              configuration,
              parts,
            }),
            configSnapshotJson,
            auditExportJson,
            recentLogsJsonl,
            signal: operationController.signal,
          });
          throwIfAborted(operationController.signal);
          return result;
        },
        {
          isolationLevel: 'RepeatableRead',
          maxWait: 5_000,
          timeout: transactionTimeoutMs,
        },
      );
      archive = await transactionResult;
      throwIfAborted(operationController.signal);
      archive.stream.once('error', (error) => {
        abortOperation(error);
        void cleanup().catch(() => undefined);
      });
      onOperationAbort = (): void => {
        if (archive !== null && !archive.stream.destroyed) {
          const reason = operationController.signal.reason;
          archive.stream.destroy(
            reason instanceof Error ? reason : new Error('Support bundle aborted'),
          );
        }
        void cleanup().catch(() => undefined);
      };
      operationController.signal.addEventListener('abort', onOperationAbort, {
        once: true,
      });
      throwIfAborted(operationController.signal);

      await awaitWithAbort(
        recordSupportBundleAudit(this.prisma, {
          actorUserId: input.actorUserId,
          requestId: input.requestId,
          parts,
        }),
        operationController.signal,
      );
      throwIfAborted(operationController.signal);

      return {
        ...archive,
        cleanup,
      };
    } catch (error) {
      await cleanup();
      if (operationController.signal.aborted) {
        throw abortReason(operationController.signal);
      }
      throw error;
    }
  }

  private async readSettingsSnapshot(): Promise<
    Readonly<Record<string, SettingValue>>
  > {
    const [publicSettings, privateSettings] = await Promise.all([
      this.settingsService.getPublicSettings(),
      this.settingsService.getPrivateSettings(),
    ]);
    return mergeSettingRecords(publicSettings, privateSettings);
  }

  private streamRecentLogs(
    configuration: SupportBundleConfiguration,
    generatedAt: Date,
    transaction: Prisma.TransactionClient,
    signal: AbortSignal,
  ): Readable {
    const since = new Date(
      generatedAt.getTime() - configuration.recentLogsMinutes * 60_000,
    );
    const entries = this.requestLogStore.streamSince(
      since,
      transaction,
      signal,
    );
    async function* lines(): AsyncGenerator<string> {
      for await (const entry of entries) {
        throwIfAborted(signal);
        yield serializeSupportBundleRecentLogLine(entry);
      }
    }
    return Readable.from(lines(), { objectMode: false });
  }
}

function awaitWithAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }

  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  return Promise.race([operation, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Support bundle generation was cancelled');
}
