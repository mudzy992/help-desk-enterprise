import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { redactSensitiveExportText } from '../../common/logging/sensitive-export-redaction';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import { auditLogActions, auditLogEntityTypes } from '../audit-log/audit-log.constants';
import { AuditLogSupportBundleSnapshotError } from '../audit-log/audit-log.support-bundle-snapshot.types';
import { AuditLogService } from '../audit-log/audit-log.service';
import type { JsonValue } from '../change-log/change-log.types';
import { SettingsService } from '../settings/settings.service';
import { SETTINGS_REGISTRY } from '../settings/settings.registry-token';
import type {
  SettingsRegistry,
  SettingValue,
} from '../settings/settings.types';
import { StepUpPolicyService } from '../security/step-up-policy.service';
import { stepUpPurposes } from '../security/step-up-purposes';
import { ObservabilityConfigurationLoader } from './observability-configuration.loader';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import { buildSupportBundleArchive } from './build-support-bundle-archive';
import { supportBundleGenerationLimits } from './support-bundle.limits';
import { serializeSupportBundleRecentLogLine } from './serialize-support-bundle-recent-log';
import { createSupportBundleConfigSnapshotStream } from './stream-support-bundle-config-snapshot';
import {
  isSupportBundleConfigSettingDefinitionAllowed,
  supportBundleConfigSettingAllowlist,
  selectSupportBundleConfigSettings,
} from './support-bundle-content-allowlist';
import {
  createSupportBundleManifest,
  listSupportBundleParts,
} from './create-support-bundle-manifest';
import { recordSupportBundleAudit } from './record-support-bundle-audit';
import {
  recordSupportBundleExportLifecycleAudit,
  type SupportBundleExportLifecycleFailureReason,
} from './record-support-bundle-export-lifecycle-audit';
import { SupportBundleAdmissionControl } from './support-bundle-admission-control';
import { SupportBundleExportRequestStore } from './support-bundle-export-request-store';
import {
  isCanonicalSupportBundleAuditSelection,
  normalizeSupportBundleAuditSelection,
  sameSupportBundleAuditSelection,
  type SupportBundleAuditSelection,
} from './support-bundle-audit-policy';
import {
  normalizeSupportBundleExportScope,
  supportBundleExportPolicy,
  type SupportBundleExportScope,
} from './support-bundle-export-policy';
import type {
  SupportBundleArchive,
  SupportBundleConfiguration,
  SupportBundleExportArchive,
  SupportBundleExportDeliveryOutcome,
} from './observability.types';
import type { SupportBundleExportRequestRecord } from './support-bundle-export-request.types';
import { toSupportBundleExportRequestView } from './support-bundle-export-request.types';

@Injectable()
export class SupportBundleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settingsService: SettingsService,
    private readonly auditLogService: AuditLogService,
    private readonly configurationLoader: ObservabilityConfigurationLoader,
    private readonly requestLogStore: RecentRequestLogStore,
    private readonly admissionControl: SupportBundleAdmissionControl,
    private readonly stepUpPolicy: StepUpPolicyService,
    private readonly exportRequests: SupportBundleExportRequestStore,
    @Inject(SETTINGS_REGISTRY)
    private readonly settingsRegistry: SettingsRegistry,
  ) {}

  /** Create a short-lived, immutable request; it is not usable until its audit write succeeds. */
  async requestExport(input: {
    readonly actorUserId: string;
    readonly sessionId: string | null;
    readonly requestId: string;
    readonly code?: string;
    readonly reason: string;
    readonly scope: readonly unknown[];
    readonly auditSelection?: unknown;
    readonly now?: Date;
  }): Promise<ReturnType<typeof toSupportBundleExportRequestView>> {
    const reason = normalizeExportReason(input.reason);
    if (reason === null) {
      throw new ObservabilityError(observabilityErrorCodes.invalidReason);
    }
    const scope = normalizeSupportBundleExportScope(input.scope);
    if (scope === null) {
      throw new ObservabilityError(observabilityErrorCodes.invalidScope);
    }
    const now = input.now ?? new Date();
    const auditSelection = normalizeRequestedAuditSelection(
      scope,
      input.auditSelection,
      now,
    );
    await this.stepUpPolicy.assertConfirmed({
      caller: { subjectId: input.actorUserId, sessionId: input.sessionId },
      purpose: stepUpPurposes.supportBundleRequest,
      code: input.code,
      requireLocalSuperAdmin: true,
    });
    const configuration = await this.configurationLoader.load();
    assertScopeAllowed(scope, configuration);

    const nowMs = now.getTime();
    const request: SupportBundleExportRequestRecord = {
      id: randomUUID(),
      status: 'PENDING_AUDIT',
      requestedByUserId: input.actorUserId,
      reason,
      scope,
      auditSelection,
      createdAt: now.toISOString(),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + supportBundleExportPolicy.requestValidityMs,
    };
    await this.exportRequests.create(request);

    try {
      await recordAuditEntry(this.prisma, {
        action: auditLogActions.supportBundleExportRequested,
        entityType: auditLogEntityTypes.supportBundle,
        entityId: request.id,
        metadata: {
          expiresAt: new Date(request.expiresAtMs).toISOString(),
          reason: redactSensitiveExportText(reason),
          scope: [...scope],
          auditSelection,
        } as JsonValue,
        actorUserId: input.actorUserId,
        requestId: input.requestId,
      });
    } catch (error) {
      // PENDING_AUDIT is never listed, approved, or downloadable. Try to release
      // the per-actor slot; if Redis is unavailable, expiry remains the safe backstop.
      await this.exportRequests
        .transition({
          requestId: request.id,
          expectedStatus: 'PENDING_AUDIT',
          nextStatus: 'FAILED',
          nowMs: Date.now(),
          releaseActorLock: true,
        })
        .catch(() => undefined);
      throw error;
    }

    const activated = await this.exportRequests.transition({
      requestId: request.id,
      expectedStatus: 'PENDING_AUDIT',
      nextStatus: 'PENDING_APPROVAL',
      nowMs: input.now?.getTime() ?? Date.now(),
      expectedAuditSelection: auditSelection,
    });
    return toSupportBundleExportRequestView(activated);
  }

  async listOpenExportRequests(now = new Date()) {
    const requests = await this.exportRequests.listOpen(now.getTime());
    return requests.map(toSupportBundleExportRequestView);
  }

  /** A second, distinct SuperAdmin approves the exact scope after a fresh factor check. */
  async approveExport(input: {
    readonly requestId: string;
    readonly actorUserId: string;
    readonly sessionId: string | null;
    readonly requestContextId: string;
    readonly code?: string;
    readonly scope: readonly unknown[];
    readonly auditSelection?: unknown;
    readonly now?: Date;
  }): Promise<ReturnType<typeof toSupportBundleExportRequestView>> {
    const request = await this.requireExportRequest(input.requestId);
    if (request.requestedByUserId === input.actorUserId) {
      throw new ObservabilityError(observabilityErrorCodes.approverMustDiffer);
    }
    if (request.status !== 'PENDING_APPROVAL') {
      throw new ObservabilityError(
        request.status === 'APPROVED'
          ? observabilityErrorCodes.requestAlreadyConsumed
          : observabilityErrorCodes.approvalRequired,
      );
    }
    const requestedScope = normalizeSupportBundleExportScope(request.scope);
    const approvedScope = normalizeSupportBundleExportScope(input.scope);
    if (
      requestedScope === null ||
      approvedScope === null ||
      !sameScope(requestedScope, approvedScope)
    ) {
      throw new ObservabilityError(observabilityErrorCodes.scopeMismatch);
    }

    const now = input.now ?? new Date();
    const requestedAuditSelection = request.auditSelection ?? null;
    const approvedAuditSelection = normalizeRequestedAuditSelection(
      requestedScope,
      input.auditSelection,
      now,
    );
    if (!sameSupportBundleAuditSelection(requestedAuditSelection, approvedAuditSelection)) {
      throw new ObservabilityError(observabilityErrorCodes.scopeMismatch);
    }
    if (now.getTime() >= request.expiresAtMs) {
      throw new ObservabilityError(observabilityErrorCodes.requestExpired);
    }
    await this.stepUpPolicy.assertConfirmed({
      caller: { subjectId: input.actorUserId, sessionId: input.sessionId },
      purpose: stepUpPurposes.supportBundleApproval,
      code: input.code,
      requireLocalSuperAdmin: true,
    });
    const currentConfiguration = await this.configurationLoader.load();
    assertScopeAllowed(requestedScope, currentConfiguration);

    const approvalExpiresAtMs = Math.min(
      request.expiresAtMs,
      now.getTime() + supportBundleExportPolicy.approvalValidityMs,
    );
    await this.exportRequests.transition({
      requestId: request.id,
      expectedStatus: 'PENDING_APPROVAL',
      nextStatus: 'APPROVAL_AUDIT_PENDING',
      nowMs: now.getTime(),
      actorUserId: input.actorUserId,
      requireDifferentApprover: true,
      expectedScope: requestedScope,
      expectedAuditSelection: requestedAuditSelection,
      patch: {
        approvedByUserId: input.actorUserId,
        approvedAt: now.toISOString(),
        approvedAtMs: now.getTime(),
        approvalExpiresAtMs,
      },
      nextOpenExpiryMs: approvalExpiresAtMs,
    });

    try {
      await recordAuditEntry(this.prisma, {
        action: auditLogActions.supportBundleExportApproved,
        entityType: auditLogEntityTypes.supportBundle,
        entityId: request.id,
        metadata: {
          approvalExpiresAt: new Date(approvalExpiresAtMs).toISOString(),
          scope: [...requestedScope],
          auditSelection: requestedAuditSelection,
        } as JsonValue,
        actorUserId: input.actorUserId,
        requestId: input.requestContextId,
      });
    } catch (error) {
      await this.exportRequests
        .transition({
          requestId: request.id,
          expectedStatus: 'APPROVAL_AUDIT_PENDING',
          nextStatus: 'FAILED',
          nowMs: Date.now(),
          releaseActorLock: true,
        })
        .catch(() => undefined);
      throw error;
    }

    const approved = await this.exportRequests.transition({
      requestId: request.id,
      expectedStatus: 'APPROVAL_AUDIT_PENDING',
      nextStatus: 'APPROVED',
      nowMs: input.now?.getTime() ?? Date.now(),
      expectedAuditSelection: requestedAuditSelection,
    });
    return toSupportBundleExportRequestView(approved);
  }

  /** Consume approval and identity proof exactly once before any archive work begins. */
  async downloadApprovedExport(input: {
    readonly requestId: string;
    readonly actorUserId: string;
    readonly sessionId: string | null;
    readonly requestContextId: string;
    readonly code?: string;
    readonly signal?: AbortSignal;
    readonly now?: Date;
  }): Promise<SupportBundleExportArchive> {
    const request = await this.requireExportRequest(input.requestId);
    if (request.requestedByUserId !== input.actorUserId) {
      throw new ObservabilityError(observabilityErrorCodes.requestNotOwned);
    }
    if (request.status !== 'APPROVED') {
      throw new ObservabilityError(
        request.status === 'PENDING_APPROVAL' ||
          request.status === 'PENDING_AUDIT' ||
          request.status === 'APPROVAL_AUDIT_PENDING'
          ? observabilityErrorCodes.approvalRequired
          : observabilityErrorCodes.requestAlreadyConsumed,
      );
    }
    const scope = normalizeSupportBundleExportScope(request.scope);
    const auditSelection = request.auditSelection ?? null;
    if (
      scope === null ||
      request.approvedByUserId === undefined ||
      (scope.includes('audit')
        ? auditSelection === null || !isCanonicalSupportBundleAuditSelection(auditSelection)
        : auditSelection !== null)
    ) {
      throw new ObservabilityError(observabilityErrorCodes.requestStorageUnavailable);
    }
    const now = input.now ?? new Date();
    if (
      now.getTime() >= request.expiresAtMs ||
      request.approvalExpiresAtMs === undefined ||
      now.getTime() >= request.approvalExpiresAtMs
    ) {
      throw new ObservabilityError(observabilityErrorCodes.requestExpired);
    }

    await this.stepUpPolicy.assertConfirmed({
      caller: { subjectId: input.actorUserId, sessionId: input.sessionId },
      purpose: stepUpPurposes.supportBundleDownload,
      code: input.code,
      requireLocalSuperAdmin: true,
    });

    await this.exportRequests.transition({
      requestId: request.id,
      expectedStatus: 'APPROVED',
      nextStatus: 'GENERATING',
      nowMs: now.getTime(),
      actorUserId: input.actorUserId,
      expectedScope: scope,
      expectedAuditSelection: auditSelection,
      releaseActorLock: true,
    });

    let archive: SupportBundleArchive | null = null;
    try {
      // This durable intent is committed before configuration, audit, or log data
      // is read. If the audit store is unavailable, createArchive is never called.
      await recordSupportBundleExportLifecycleAudit(this.prisma, {
        event: 'started',
        actorUserId: input.actorUserId,
        requestId: input.requestContextId,
        exportRequestId: request.id,
        scope,
      });
      archive = await this.createArchive({
        actorUserId: input.actorUserId,
        requestId: input.requestContextId,
        exportRequestId: request.id,
        scope,
        auditSelection,
        signal: input.signal,
      });
    } catch (error) {
      if (archive !== null) await archive.cleanup().catch(() => undefined);
      const interrupted = input.signal?.aborted === true;
      if (interrupted) {
        await recordSupportBundleExportLifecycleAudit(this.prisma, {
          event: 'interrupted',
          reason: 'client_aborted',
          actorUserId: input.actorUserId,
          requestId: input.requestContextId,
          exportRequestId: request.id,
          scope,
        }).catch(() => undefined);
      } else {
        await recordSupportBundleExportLifecycleAudit(this.prisma, {
          event: 'failed',
          reason: generationFailureReason(error),
          actorUserId: input.actorUserId,
          requestId: input.requestContextId,
          exportRequestId: request.id,
          scope,
        }).catch(() => undefined);
      }
      await this.exportRequests
        .transition({
          requestId: request.id,
          expectedStatus: 'GENERATING',
          nextStatus: interrupted ? 'INTERRUPTED' : 'FAILED',
          nowMs: Date.now(),
        })
        .catch(() => undefined);
      throw error;
    }

    try {
      await this.exportRequests.transition({
        requestId: request.id,
        expectedStatus: 'GENERATING',
        nextStatus: 'COMPLETED',
        nowMs: Date.now(),
        patch: {
          completedAt: new Date().toISOString(),
          completedAtMs: Date.now(),
        },
      });
    } catch (error) {
      await archive.cleanup().catch(() => undefined);
      await recordSupportBundleExportLifecycleAudit(this.prisma, {
        event: 'failed',
        reason: 'state_transition_failed',
        actorUserId: input.actorUserId,
        requestId: input.requestContextId,
        exportRequestId: request.id,
        scope,
      }).catch(() => undefined);
      await this.exportRequests
        .transition({
          requestId: request.id,
          expectedStatus: 'GENERATING',
          nextStatus: 'FAILED',
          nowMs: Date.now(),
        })
        .catch(() => undefined);
      throw error;
    }

    let deliveryAuditStarted = false;
    let deliveryAuditSettled = false;
    const auditBase = {
      actorUserId: input.actorUserId,
      requestId: input.requestContextId,
      exportRequestId: request.id,
      scope,
    } as const;
    const recordDeliveryStarted = async (): Promise<void> => {
      if (deliveryAuditStarted) return;
      await recordSupportBundleExportLifecycleAudit(this.prisma, {
        ...auditBase,
        event: 'download-started',
      });
      deliveryAuditStarted = true;
    };
    const recordDeliveryOutcome = async (
      outcome: SupportBundleExportDeliveryOutcome,
    ): Promise<void> => {
      if (deliveryAuditSettled) return;
      deliveryAuditSettled = true;
      if (outcome.outcome === 'downloaded') {
        await recordSupportBundleExportLifecycleAudit(this.prisma, {
          ...auditBase,
          event: 'downloaded',
          bytes: outcome.bytes,
          durationMs: outcome.durationMs,
        });
      } else if (outcome.outcome === 'failed') {
        await recordSupportBundleExportLifecycleAudit(this.prisma, {
          ...auditBase,
          event: 'download-failed',
          reason: outcome.reason,
          bytes: outcome.bytes,
        });
      } else {
        await recordSupportBundleExportLifecycleAudit(this.prisma, {
          ...auditBase,
          event: 'download-interrupted',
          reason: 'client_aborted',
          bytes: outcome.bytes,
        });
      }
    };

    return { ...archive, recordDeliveryStarted, recordDeliveryOutcome };
  }

  /**
   * Internal archive pipeline. The controller never exposes this method: the
   * only HTTP download path consumes an approved request through the method above.
   */
  async createArchive(input: {
    readonly actorUserId: string;
    readonly requestId: string;
    readonly exportRequestId?: string;
    readonly scope: readonly SupportBundleExportScope[];
    readonly auditSelection: SupportBundleAuditSelection | null;
    readonly signal?: AbortSignal;
  }): Promise<SupportBundleArchive> {
    assertValidInternalScope(input.scope);
    const normalizedAuditSelection = normalizeRequestedAuditSelection(
      input.scope,
      input.auditSelection,
      new Date(),
    );
    if (!sameSupportBundleAuditSelection(normalizedAuditSelection, input.auditSelection)) {
      throw new ObservabilityError(observabilityErrorCodes.invalidAuditSelection);
    }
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
      // Admission precedes every configuration/read path; concurrent requests
      // do not fan out settings reads and denied requests do not charge quota.
      lease = await this.admissionControl.acquire();
      onLeaseAbort = (): void => abortOperation(lease?.signal.reason);
      lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
      if (lease.signal.aborted) onLeaseAbort();
      throwIfAborted(operationController.signal);

      const loadedConfiguration = await awaitWithAbort(
        this.configurationLoader.load(),
        operationController.signal,
      );
      assertScopeAllowed(input.scope, loadedConfiguration);
      const configuration = applyRequestedScope(
        input.scope,
        loadedConfiguration,
      );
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
      const auditSelectionForExport = configuration.includeAuditExport
        ? normalizedAuditSelection
        : null;
      if (configuration.includeAuditExport && auditSelectionForExport === null) {
        throw new ObservabilityError(observabilityErrorCodes.invalidAuditSelection);
      }
      const transactionResult = await this.prisma.$transaction(
        async (transaction) => {
          throwIfAborted(operationController.signal);
          const auditFilter =
            auditSelectionForExport === null
              ? null
              : await this.auditLogService.resolveSupportBundleSnapshotQuery(
                  auditSelectionForExport,
                  transaction,
                );
          const auditSummary =
            auditFilter === null
              ? null
              : await this.auditLogService.prepareSupportBundleSnapshot(
                  auditFilter,
                  transaction,
                  operationController.signal,
                );
          const auditExport =
            auditSummary === null || auditSelectionForExport === null
              ? null
              : { ...auditSummary, selection: auditSelectionForExport };
          const configSnapshotJson =
            settings === null
              ? null
              : createSupportBundleConfigSnapshotStream({
                  prisma: transaction,
                  settings,
                  registry: this.settingsRegistry,
                  capturedAt: generatedAt,
                  signal: operationController.signal,
                });
          const auditExportJson =
            auditFilter === null || auditSummary === null
              ? null
              : this.auditLogService.streamSupportBundleSnapshotJson(
                  auditFilter,
                  auditSummary,
                  transaction,
                  operationController.signal,
                );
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
              requestId: input.exportRequestId ?? input.requestId,
              actorUserId: input.actorUserId,
              configuration,
              parts,
              scope: input.scope,
              auditExport,
            }),
            configSnapshotJson,
            auditExportJson,
            recentLogsJsonl,
            signal: operationController.signal,
          });
          throwIfAborted(operationController.signal);
          return { archive: result, auditExport };
        },
        {
          isolationLevel: 'RepeatableRead',
          maxWait: 5_000,
          timeout: transactionTimeoutMs,
        },
      );
      archive = transactionResult.archive;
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
          exportRequestId: input.exportRequestId,
          scope: input.scope,
          parts,
          auditExport: transactionResult.auditExport,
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
      if (error instanceof AuditLogSupportBundleSnapshotError) {
        throw mapAuditSnapshotError(error);
      }
      throw error;
    }
  }

  private async readSettingsSnapshot(): Promise<
    Readonly<Record<string, SettingValue>>
  > {
    const settings: Record<string, SettingValue> = {};
    await Promise.all(
      supportBundleConfigSettingAllowlist.map(async (key) => {
        const definition = this.settingsRegistry.getDefinition(key);
        if (!isSupportBundleConfigSettingDefinitionAllowed(definition)) {
          return;
        }
        const value = await this.settingsService.getSetting(key);
        if (value !== undefined) settings[key] = value;
      }),
    );
    return selectSupportBundleConfigSettings(settings, this.settingsRegistry);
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

  private async requireExportRequest(
    requestId: string,
  ): Promise<SupportBundleExportRequestRecord> {
    const request = await this.exportRequests.get(requestId);
    if (request === null) {
      throw new ObservabilityError(observabilityErrorCodes.requestNotFound);
    }
    return request;
  }
}

function normalizeRequestedAuditSelection(
  scope: readonly SupportBundleExportScope[],
  value: unknown,
  now: Date,
): SupportBundleAuditSelection | null {
  if (!scope.includes('audit')) {
    if (value !== undefined && value !== null) {
      throw new ObservabilityError(observabilityErrorCodes.invalidAuditSelection);
    }
    return null;
  }
  const selection = normalizeSupportBundleAuditSelection(value, now);
  if (selection === null) {
    throw new ObservabilityError(observabilityErrorCodes.invalidAuditSelection);
  }
  return selection;
}

function generationFailureReason(
  error: unknown,
): Extract<SupportBundleExportLifecycleFailureReason, 'generation_failed' | 'generation_timed_out'> {
  return error instanceof ObservabilityError && error.code === observabilityErrorCodes.timedOut
    ? 'generation_timed_out'
    : 'generation_failed';
}

function mapAuditSnapshotError(
  error: AuditLogSupportBundleSnapshotError,
): ObservabilityError {
  switch (error.code) {
    case 'INVALID_SELECTION':
      return new ObservabilityError(observabilityErrorCodes.invalidAuditSelection);
    case 'SIZE_LIMIT_EXCEEDED':
      return new ObservabilityError(observabilityErrorCodes.sizeLimitExceeded);
    case 'INTEGRITY_FAILED':
      return new ObservabilityError(observabilityErrorCodes.auditIntegrityFailed);
    case 'SNAPSHOT_CHANGED':
      return new ObservabilityError(observabilityErrorCodes.auditSnapshotChanged);
  }
}

function normalizeExportReason(value: string): string | null {
  const reason = value
    .normalize('NFKC')
    // eslint-disable-next-line no-control-regex -- remove control characters from untrusted audit reason text
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return reason.length >= supportBundleExportPolicy.minimumReasonLength &&
    reason.length <= supportBundleExportPolicy.maximumReasonLength
    ? reason
    : null;
}

function sameScope(
  left: readonly SupportBundleExportScope[],
  right: readonly SupportBundleExportScope[],
): boolean {
  return (
    left.length === right.length &&
    left.every((section, index) => section === right[index])
  );
}

function assertValidInternalScope(
  values: readonly SupportBundleExportScope[],
): void {
  if (normalizeSupportBundleExportScope(values) === null) {
    throw new ObservabilityError(observabilityErrorCodes.invalidScope);
  }
}

function assertScopeAllowed(
  scope: readonly SupportBundleExportScope[],
  configuration: SupportBundleConfiguration,
): void {
  if (!configuration.supportBundleEnabled) {
    throw new ObservabilityError(observabilityErrorCodes.disabled);
  }
  if (
    (scope.includes('configuration') && !configuration.includeConfigSnapshot) ||
    (scope.includes('audit') && !configuration.includeAuditExport) ||
    (scope.includes('recent-logs') && !configuration.includeRecentLogs)
  ) {
    throw new ObservabilityError(observabilityErrorCodes.scopeUnavailable);
  }
}

function applyRequestedScope(
  scope: readonly SupportBundleExportScope[],
  configuration: SupportBundleConfiguration,
): SupportBundleConfiguration {
  return {
    ...configuration,
    includeConfigSnapshot: scope.includes('configuration'),
    includeAuditExport: scope.includes('audit'),
    includeRecentLogs: scope.includes('recent-logs'),
  };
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
