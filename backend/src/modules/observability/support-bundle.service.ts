import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { Readable } from 'node:stream';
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
import { createSupportBundleConfigSnapshotStream } from './stream-support-bundle-config-snapshot';
import {
  createSupportBundleManifest,
  listSupportBundleParts,
} from './create-support-bundle-manifest';
import { recordSupportBundleAudit } from './record-support-bundle-audit';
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
  ) {}

  async createArchive(input: {
    readonly actorUserId: string;
    readonly requestId: string;
    readonly signal?: AbortSignal;
  }): Promise<SupportBundleArchive> {
    const configuration = await this.configurationLoader.load();
    if (!configuration.supportBundleEnabled) {
      throw new ObservabilityError(observabilityErrorCodes.disabled);
    }
    this.requestLogStore.setRetentionDays(
      configuration.requestLogRetentionDays,
    );
    throwIfAborted(input.signal);

    const generatedAt = new Date();
    const parts = listSupportBundleParts({
      includeConfigSnapshot: configuration.includeConfigSnapshot,
      includeAuditExport: configuration.includeAuditExport,
      includeRecentLogs: configuration.includeRecentLogs,
    });

    if (configuration.includeRecentLogs) {
      await this.requestLogStore.prepareSnapshot();
    }

    const settings = configuration.includeConfigSnapshot
      ? await this.readSettingsSnapshot()
      : null;
    throwIfAborted(input.signal);

    const archiveHolder: { current?: SupportBundleArchive } = {};
    try {
      const archive = await this.prisma.$transaction(
        async (transaction) => {
          throwIfAborted(input.signal);
          const configSnapshotJson =
            settings === null
              ? null
              : createSupportBundleConfigSnapshotStream({
                  prisma: transaction,
                  settings,
                  capturedAt: generatedAt,
                  signal: input.signal,
                });
          const auditExportJson = configuration.includeAuditExport
            ? this.auditLogService.streamSnapshotExportJson(
                transaction,
                input.signal,
              )
            : null;
          const recentLogsJsonl = configuration.includeRecentLogs
            ? this.streamRecentLogs(configuration, generatedAt, transaction, input.signal)
            : null;

          const archive = await buildSupportBundleArchive({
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
            signal: input.signal,
          });
          archiveHolder.current = archive;
          throwIfAborted(input.signal);
          return archive;
        },
        {
          isolationLevel: 'RepeatableRead',
          maxWait: 15_000,
          timeout: 300_000,
        },
      );
      throwIfAborted(input.signal);
      await recordSupportBundleAudit(this.prisma, {
        actorUserId: input.actorUserId,
        requestId: input.requestId,
        parts,
      });
      return archive;
    } catch (error) {
      if (archiveHolder.current !== undefined) {
        await archiveHolder.current.cleanup();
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
    signal: AbortSignal | undefined,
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
        yield `${JSON.stringify(entry)}\n`;
      }
    }
    return Readable.from(lines(), { objectMode: false });
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Support bundle generation was cancelled');
  }
}
