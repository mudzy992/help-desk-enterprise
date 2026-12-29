import { createHash } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { Readable } from 'node:stream';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuthorizationContextLoader } from '../authorization/authorization-context.loader';
import { JwtSigningSecretLoader } from '../authentication/jwt-signing-secret.loader';
import {
  auditLogActions,
  auditLogEntityTypes,
  auditLogErrorCodes,
  auditLogGenesisHash,
  auditLogSnapshotMaxRecords,
  auditLogStreamPageSize,
  auditLogSupportBundleSnapshotLimits,
} from './audit-log.constants';
import { AuditLogConfigurationLoader } from './audit-log-configuration.loader';
import { decodeAuditCursor, encodeAuditCursor } from './audit-cursor';
import {
  decodeSecurityJournalCursor,
  encodeSecurityJournalCursor,
} from './security-journal-cursor';
import { AuditLogError } from './audit-log.error';
import { AuditLogRepository } from './audit-log.repository';
import type {
  AuditExportFormat,
  AuditLogExportResult,
  AuditLogListResult,
  AuditLogListRow,
  AuditLogRecord,
  AuditLogVerifyResult,
} from './audit-log.types';
import {
  AuditLogSupportBundleSnapshotError,
  type AuditLogSupportBundleSnapshotQuery,
  type AuditLogSupportBundleSnapshotSummary,
} from './audit-log.support-bundle-snapshot.types';
import { recordAuditEntry } from './record-audit-entry';
import { selectOrganizationalUnitIdsInScope } from './select-organizational-unit-ids-in-scope';
import { supportBundleAuditSelectionToWindow } from '../observability/support-bundle-audit-policy';
import type { SupportBundleAuditSelection } from '../observability/support-bundle-audit-policy';
import {
  serializeAuditLogCsvHeader,
  serializeAuditLogCsvRow,
  serializeAuditLogJson,
  serializeAuditLogJsonRow,
  serializeAuditLogJsonRowWithMetadataBytes,
  toAuditLogExportRow,
} from './serialize-audit-log-export';
import { verifyAuditLogChain, verifyAuditLogChainIncrementally } from './verify-audit-log-chain';
import { auditHashVersions, isSupportedAuditHashVersion } from './build-canonical-audit-payload';
import { verifyAuditRedactionEpochs, type AuditChainEpochReadClient } from './audit-chain-epoch';
import { readAuditAnchorRuntimeStatus } from './audit-anchor-runtime.service';

@Injectable()
export class AuditLogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AuditLogRepository,
    private readonly configurationLoader: AuditLogConfigurationLoader,
    private readonly authorizationContextLoader: AuthorizationContextLoader,
    /*
      W2.52 (`BA-security-08`): the journal's page token is signed. The key is the install's existing
      JWT signing secret (the same one the RBAC preview token uses) — no new secret, no new store.
      `@Optional()` only keeps the OU-scoped list, which does not sign, constructible on its own.
    */
    @Optional() private readonly signingSecretLoader?: JwtSigningSecretLoader,
  ) {}

  async list(input: {
    readonly actorUserId: string;
    readonly organizationalUnitId: string;
    readonly take: number;
    readonly cursor: string | null;
  }): Promise<AuditLogListResult> {
    const cursorId = decodeAuditCursor(input.cursor);
    const authContext = await this.authorizationContextLoader.loadBySubjectId(input.actorUserId);
    if (authContext === null) {
      throw new AuditLogError(auditLogErrorCodes.forbidden);
    }
    const units = await this.repository.listOrganizationalUnits();
    const requested = units.find((unit) => unit.id === input.organizationalUnitId);
    if (requested === undefined) {
      throw new AuditLogError(auditLogErrorCodes.organizationalUnitNotFound);
    }
    const scopedIds = selectOrganizationalUnitIdsInScope(units, requested.ouPath);
    const page = await this.repository.listPage({
      organizationalUnitIds: scopedIds,
      includeGlobalRecords: authContext.isSuperAdmin,
      take: input.take,
      cursor: cursorId,
    });
    return this.toListPage(page.items, page.nextCursor);
  }

  /**
   * Paket 5.4.0-d (M6): the SUPER_ADMIN security journal. The `auth.` prefix is
   * enforced in the repository query, not at the caller, so a non-auth action
   * can never be read through this path even by a future caller that forgets
   * to check. Rows keep the exact shape the OU-scoped list returns.
   */
  async listAuthSecurityEvents(input: {
    readonly action: string | null;
    readonly userId: string | null;
    readonly take: number;
    readonly cursor: string | null;
  }): Promise<AuditLogListResult> {
    const filter = { action: input.action, userId: input.userId };
    /*
      W2.52 (`BA-security-08`): the cursor is a **signed** envelope that names the filter it belongs
      to. It is verified here — before the repository is touched — so a forged, truncated or
      replayed token costs no query, and a cursor issued for another filter cannot be used to page a
      different result set. A request without a cursor needs no key at all.
    */
    const signingSecret = input.cursor === null ? null : await this.journalSigningSecret();
    const cursorId = decodeSecurityJournalCursor(input.cursor, filter, signingSecret ?? '');
    const page = await this.repository.listAuthPage({
      action: input.action,
      userId: input.userId,
      take: input.take,
      cursor: cursorId,
    });
    const nextId = page.nextCursor;
    const nextCursor =
      nextId === null
        ? null
        : encodeSecurityJournalCursor(
            { id: nextId, ...filter },
            signingSecret ?? (await this.journalSigningSecret()),
          );
    return this.toListPage(page.items, nextCursor, (id) => id);
  }

  /**
   * W2.52: without the key a page token cannot be verified, so the journal refuses to continue
   * pagination (`503 AUDIT_CURSOR_UNAVAILABLE`) instead of serving an unverifiable one. First pages
   * still work: they need no token.
   */
  private async journalSigningSecret(): Promise<string> {
    if (this.signingSecretLoader === undefined) {
      throw new AuditLogError(auditLogErrorCodes.cursorUnavailable);
    }
    try {
      return await this.signingSecretLoader.load();
    } catch {
      throw new AuditLogError(auditLogErrorCodes.cursorUnavailable);
    }
  }

  /**
   * Paket 5.4.0-f follow-up: list rows carry the actor's display name next to
   * the id. The UI showed `actorUserId` ("usr_…"), which tells an operator
   * nothing; the name is resolved with one query per page. The export path
   * (`export` below) deliberately keeps the export shape untouched.
   */
  private async toListPage(
    records: readonly AuditLogRecord[],
    nextCursor: string | null,
    encodeCursor: (id: string) => string = encodeAuditCursor,
  ): Promise<AuditLogListResult> {
    const rows = records.map(toAuditLogExportRow);
    const actorIds = [
      ...new Set(rows.map((row) => row.actorUserId).filter((id): id is string => id !== null)),
    ];
    // No actor on this page (e.g. a page of failed sign-ins) = no query at all.
    const names =
      actorIds.length === 0
        ? new Map<string, string>()
        : await this.repository.listActorDisplayNames(actorIds);
    const items: AuditLogListRow[] = rows.map((row) => ({
      ...row,
      actorDisplayName: row.actorUserId === null ? null : (names.get(row.actorUserId) ?? null),
    }));
    return { items, nextCursor: nextCursor === null ? null : encodeCursor(nextCursor) };
  }

  async export(input: {
    readonly actorUserId: string;
    readonly organizationalUnitId: string;
    readonly format: AuditExportFormat;
    readonly requestId: string | null;
  }): Promise<AuditLogExportResult> {
    const configuration = await this.configurationLoader.load();
    if (!configuration.exportEnabled) {
      throw new AuditLogError(auditLogErrorCodes.exportDisabled);
    }
    if (!configuration.allowedFormats.includes(input.format)) {
      throw new AuditLogError(auditLogErrorCodes.formatNotAllowed);
    }
    const authContext = await this.authorizationContextLoader.loadBySubjectId(input.actorUserId);
    if (authContext === null) {
      throw new AuditLogError(auditLogErrorCodes.forbidden);
    }
    const units = await this.repository.listOrganizationalUnits();
    const requested = units.find((unit) => unit.id === input.organizationalUnitId);
    if (requested === undefined) {
      throw new AuditLogError(auditLogErrorCodes.organizationalUnitNotFound);
    }
    const scopedIds = selectOrganizationalUnitIdsInScope(units, requested.ouPath);
    const repository = this.repository;
    const prisma = this.prisma;
    const includeGlobalRecords = authContext.isSuperAdmin;
    const pageSize = auditLogStreamPageSize;
    async function* chunks(): AsyncGenerator<string> {
      let after: { createdAt: Date; id: string } | null = null;
      let recordCount = 0;
      let completed = false;
      let firstJson = true;
      try {
        yield input.format === 'csv' ? serializeAuditLogCsvHeader() : '[';
        for (;;) {
          const page = await repository.listForExportPage({
            organizationalUnitIds: scopedIds,
            includeGlobalRecords,
            take: pageSize,
            after,
          });
          for (const record of page) {
            const row = toAuditLogExportRow(record);
            yield input.format === 'csv'
              ? serializeAuditLogCsvRow(row)
              : `${firstJson ? '' : ','}${serializeAuditLogJsonRow(row)}`;
            firstJson = false;
            recordCount += 1;
          }
          const last = page.at(-1);
          if (last === undefined || page.length < pageSize) break;
          after = { createdAt: last.createdAt, id: last.id };
        }
        if (input.format === 'json') yield ']\n';
        completed = true;
      } finally {
        await recordAuditEntry(prisma, {
          action: auditLogActions.auditExport,
          entityType: auditLogEntityTypes.auditLog,
          entityId: input.organizationalUnitId,
          metadata: { format: input.format, recordCount, completed },
          actorUserId: input.actorUserId,
          requestId: input.requestId,
          organizationalUnitId: input.organizationalUnitId,
          hashAlgorithm: configuration.hashAlgorithm,
        });
      }
    }
    return {
      format: input.format,
      fileName: input.format === 'csv' ? 'audit-log.csv' : 'audit-log.json',
      contentType:
        input.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      stream: Readable.from(chunks()),
    };
  }

  async snapshotExportJson(): Promise<string> {
    const records = await this.repository.listRecentChainSnapshot(auditLogSnapshotMaxRecords);
    return serializeAuditLogJson(records.map(toAuditLogExportRow));
  }

  streamSnapshotExportJson(transaction: Prisma.TransactionClient, signal?: AbortSignal): Readable {
    const chunks = async function* (service: AuditLogService): AsyncGenerator<string> {
      const start = await service.repository.findRecentSnapshotStart(
        auditLogSnapshotMaxRecords,
        transaction,
      );
      let after: { readonly createdAt: Date; readonly id: string } | null = null;
      let emitted = 0;
      let first = true;
      yield '[';
      while (emitted < auditLogSnapshotMaxRecords) {
        assertNotAborted(signal);
        const page = await service.repository.listRecentSnapshotPage({
          start,
          after,
          take: Math.min(auditLogStreamPageSize, auditLogSnapshotMaxRecords - emitted),
          client: transaction,
        });
        assertNotAborted(signal);
        if (page.length === 0) break;
        for (const record of page) {
          yield first ? '' : ',';
          yield serializeAuditLogJsonRow(toAuditLogExportRow(record));
          first = false;
          emitted += 1;
        }
        const last = page.at(-1);
        if (last === undefined) break;
        after = { createdAt: last.createdAt, id: last.id };
      }
      yield ']\n';
    };
    return Readable.from(chunks(this), { objectMode: false });
  }

  /** Resolve the exact OU visibility set within the export's RepeatableRead transaction. */
  async resolveSupportBundleSnapshotQuery(
    selection: SupportBundleAuditSelection,
    transaction: Prisma.TransactionClient,
  ): Promise<AuditLogSupportBundleSnapshotQuery> {
    const window = supportBundleAuditSelectionToWindow(selection);
    if (selection.organizationalUnitId === null) {
      return {
        ...window,
        organizationalUnitIds: null,
        includeGlobalRecords: true,
      };
    }

    const units = await this.repository.listOrganizationalUnits(transaction);
    const requested = units.find((unit) => unit.id === selection.organizationalUnitId);
    if (requested === undefined) {
      throw new AuditLogSupportBundleSnapshotError('INVALID_SELECTION');
    }
    return {
      ...window,
      organizationalUnitIds: selectOrganizationalUnitIdsInScope(units, requested.ouPath),
      // Match the existing AuditLogService SuperAdmin view: OU descendants plus global entries.
      includeGlobalRecords: true,
    };
  }

  /**
   * Preflights and verifies the exact filtered support-bundle snapshot before
   * constructing its manifest. Only row hashes are checked here: a filtered
   * date/OU excerpt can omit predecessor rows, so chain continuity is disclosed
   * as unverified rather than overstated as a full-chain verification.
   */
  async prepareSupportBundleSnapshot(
    filter: AuditLogSupportBundleSnapshotQuery,
    transaction: Prisma.TransactionClient,
    signal?: AbortSignal,
  ): Promise<AuditLogSupportBundleSnapshotSummary> {
    assertNotAborted(signal);
    const configuration = await this.configurationLoader.load();
    const preflight = await this.repository.findSupportBundleSnapshotPreflight({
      filter,
      client: transaction,
    });
    if (
      preflight.recordCount > auditLogSupportBundleSnapshotLimits.maximumRecords ||
      preflight.metadataBytes > auditLogSupportBundleSnapshotLimits.maximumMetadataBytes ||
      preflight.largestRecordMetadataBytes >
        auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes
    ) {
      throw new AuditLogSupportBundleSnapshotError('SIZE_LIMIT_EXCEEDED');
    }

    const digest = createHash('sha256');
    digest.update('[');
    let serializedBytes = Buffer.byteLength('[');
    let emitted = 0;
    let checkedRecordCount = 0;
    let sealedRecordCount = 0;
    let serializedMetadataBytes = 0;
    let after: { readonly createdAt: Date; readonly id: string } | null = null;

    while (emitted < preflight.recordCount) {
      assertNotAborted(signal);
      const page = await this.repository.listSupportBundleSnapshotPage({
        filter,
        after,
        take: auditLogSupportBundleSnapshotLimits.pageSize,
        client: transaction,
      });
      assertNotAborted(signal);
      if (page.length === 0) break;
      for (const record of page) {
        assertNotAborted(signal);
        if (emitted >= preflight.recordCount) {
          throw new AuditLogSupportBundleSnapshotError('SNAPSHOT_CHANGED');
        }
        const serializedRow = serializeAuditLogJsonRowWithMetadataBytes(
          toAuditLogExportRow(record),
        );
        if (
          serializedRow.metadataBytes >
            auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes ||
          serializedMetadataBytes + serializedRow.metadataBytes >
            auditLogSupportBundleSnapshotLimits.maximumMetadataBytes
        ) {
          throw new AuditLogSupportBundleSnapshotError('SIZE_LIMIT_EXCEEDED');
        }
        serializedMetadataBytes += serializedRow.metadataBytes;
        const chunk = `${emitted === 0 ? '' : ','}${serializedRow.json}`;
        const chunkBytes = Buffer.byteLength(chunk);
        if (
          serializedBytes + chunkBytes + Buffer.byteLength(']\n') >
          auditLogSupportBundleSnapshotLimits.maximumSerializedBytes
        ) {
          throw new AuditLogSupportBundleSnapshotError('SIZE_LIMIT_EXCEEDED');
        }
        digest.update(chunk);
        serializedBytes += chunkBytes;

        if (configuration.tamperEvidentEnabled) {
          const hashVersion = record.hashVersion ?? auditHashVersions.v1;
          if (!isSupportedAuditHashVersion(hashVersion)) {
            throw new AuditLogSupportBundleSnapshotError('INTEGRITY_FAILED');
          }
          const partition =
            hashVersion === auditHashVersions.v5 || hashVersion === auditHashVersions.v6
              ? (record.chainPartition ?? '')
              : 'global';
          let valid = false;
          let sealed = 0;
          try {
            const result = verifyAuditLogChain({
              records: [record],
              hashAlgorithm: configuration.hashAlgorithm,
              partitionStarts: new Map([[partition, record.previousHash ?? auditLogGenesisHash]]),
            });
            valid = result.valid;
            sealed = result.sealedCount ?? 0;
          } catch {
            throw new AuditLogSupportBundleSnapshotError('INTEGRITY_FAILED');
          }
          if (!valid) {
            throw new AuditLogSupportBundleSnapshotError('INTEGRITY_FAILED');
          }
          sealedRecordCount += sealed;
          checkedRecordCount += sealed === 0 ? 1 : 0;
        }

        emitted += 1;
      }
      const last = page.at(-1);
      if (last === undefined) break;
      after = { createdAt: last.createdAt, id: last.id };
    }

    const trailing = await this.repository.listSupportBundleSnapshotPage({
      filter,
      after,
      take: 1,
      client: transaction,
    });
    if (emitted !== preflight.recordCount || trailing.length > 0) {
      throw new AuditLogSupportBundleSnapshotError('SNAPSHOT_CHANGED');
    }

    const suffix = ']\n';
    serializedBytes += Buffer.byteLength(suffix);
    if (serializedBytes > auditLogSupportBundleSnapshotLimits.maximumSerializedBytes) {
      throw new AuditLogSupportBundleSnapshotError('SIZE_LIMIT_EXCEEDED');
    }
    digest.update(suffix);

    return {
      recordCount: emitted,
      serializedBytes,
      sha256: digest.digest('hex'),
      integrity: {
        status: !configuration.tamperEvidentEnabled
          ? 'disabled'
          : sealedRecordCount > 0
            ? 'partial'
            : 'verified',
        verification: 'selected-record-hashes',
        chainContinuity: 'not-verified-for-filtered-snapshot',
        checkedRecordCount,
        sealedRecordCount,
      },
    };
  }

  /** Re-reads under the same RepeatableRead transaction and binds the streamed bytes to the manifest summary. */
  streamSupportBundleSnapshotJson(
    filter: AuditLogSupportBundleSnapshotQuery,
    summary: AuditLogSupportBundleSnapshotSummary,
    transaction: Prisma.TransactionClient,
    signal?: AbortSignal,
  ): Readable {
    const chunks = async function* (service: AuditLogService): AsyncGenerator<string> {
      const digest = createHash('sha256');
      digest.update('[');
      let serializedBytes = Buffer.byteLength('[');
      let emitted = 0;
      let serializedMetadataBytes = 0;
      let after: { readonly createdAt: Date; readonly id: string } | null = null;
      yield '[';

      while (emitted < summary.recordCount) {
        assertNotAborted(signal);
        const page = await service.repository.listSupportBundleSnapshotPage({
          filter,
          after,
          take: auditLogSupportBundleSnapshotLimits.pageSize,
          client: transaction,
        });
        assertNotAborted(signal);
        if (page.length === 0) break;
        for (const record of page) {
          assertNotAborted(signal);
          if (emitted >= summary.recordCount) {
            throw new AuditLogSupportBundleSnapshotError('SNAPSHOT_CHANGED');
          }
          const serializedRow = serializeAuditLogJsonRowWithMetadataBytes(
            toAuditLogExportRow(record),
          );
          if (
            serializedRow.metadataBytes >
              auditLogSupportBundleSnapshotLimits.maximumRecordMetadataBytes ||
            serializedMetadataBytes + serializedRow.metadataBytes >
              auditLogSupportBundleSnapshotLimits.maximumMetadataBytes
          ) {
            throw new AuditLogSupportBundleSnapshotError('SIZE_LIMIT_EXCEEDED');
          }
          serializedMetadataBytes += serializedRow.metadataBytes;
          const chunk = `${emitted === 0 ? '' : ','}${serializedRow.json}`;
          serializedBytes += Buffer.byteLength(chunk);
          if (serializedBytes > auditLogSupportBundleSnapshotLimits.maximumSerializedBytes) {
            throw new AuditLogSupportBundleSnapshotError('SIZE_LIMIT_EXCEEDED');
          }
          digest.update(chunk);
          yield chunk;
          emitted += 1;
        }
        const last = page.at(-1);
        if (last === undefined) break;
        after = { createdAt: last.createdAt, id: last.id };
      }

      const trailing = await service.repository.listSupportBundleSnapshotPage({
        filter,
        after,
        take: 1,
        client: transaction,
      });
      const suffix = ']\n';
      serializedBytes += Buffer.byteLength(suffix);
      digest.update(suffix);
      if (
        emitted !== summary.recordCount ||
        trailing.length > 0 ||
        serializedBytes !== summary.serializedBytes ||
        digest.digest('hex') !== summary.sha256
      ) {
        throw new AuditLogSupportBundleSnapshotError('SNAPSHOT_CHANGED');
      }
      yield suffix;
    };
    return Readable.from(chunks(this), { objectMode: false });
  }

  async verify(): Promise<AuditLogVerifyResult> {
    const configuration = await this.configurationLoader.load();
    if (!configuration.tamperEvidentEnabled) {
      return { enabled: false, status: 'disabled' };
    }
    const chain = await verifyAuditLogChainIncrementally({
      readPage: (after, take) => this.repository.listChainPage({ after, take }),
      pageSize: auditLogStreamPageSize,
      hashAlgorithm: configuration.hashAlgorithm,
      start: await this.repository.findLatestCheckpoint(),
    });
    if (!chain.valid) return chain;
    /*
      W3.15 (`BA-privacy-04`): a redaction legally rewrites hashes downstream, so a
      chain that verifies is not yet a chain nobody rewrote. The epochs say which
      rewrites happened; this step says whether they cover every redacted row, are
      still the truth, and reached the external anchor.
    */
    const redactionEpochs = await verifyAuditRedactionEpochs(
      this.prisma as unknown as AuditChainEpochReadClient,
      { anchorEnabled: readAuditAnchorRuntimeStatus().enabled },
    );
    if (!redactionEpochs.ok) {
      return {
        ...chain,
        valid: false,
        firstMismatchId: redactionEpochs.rowId ?? redactionEpochs.epochId ?? 'redaction-epoch',
        firstMismatchIndex: chain.checkedCount,
        redactionEpochs,
      };
    }
    return { ...chain, redactionEpochs };
  }
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Audit snapshot export was cancelled');
  }
}
