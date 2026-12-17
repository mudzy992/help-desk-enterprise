import { invalidateConfigurationCachesAfter } from '../settings/invalidate-configuration-caches';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import {
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { ChangeLogDiffPayload } from '../change-log/change-log.types';
import { requireChangeReason } from '../change-log/require-change-reason';
import { SettingsService } from '../settings/settings.service';
import { SETTINGS_REGISTRY } from '../settings/settings.registry-token';
import type { SettingsRegistry } from '../settings/settings.types';
import { collectConfigSnapshot } from './collect-config-snapshot';
import { createConfigVersion } from './create-config-version-row';
import { recordConfigVersionAudit } from './record-config-version-audit';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { createConfigVersionStaleError } from './config-version-stale';
import { configVersioningErrorCodes } from './config-versioning.constants';
import {
  assertConfigActivationAllowed,
  requireConfigVersioningEnabled,
  requireConfigVersionRecord,
} from './config-versioning-access';
import { assertConfigVersionReadyForActivation } from './assert-config-version-ready-for-activation';
import { ConfigVersioningConfigurationLoader } from './config-versioning-configuration.loader';
import { assertConfigActivationHasDomain } from './assert-config-activation-has-domain';
import { ConfigVersioningError } from './config-versioning.error';
import { ConfigVersioningRepository } from './config-versioning.repository';
import type {
  ConfigShadowEvidence,
  ConfigValidationIssue,
  ConfigVersionDetailResponse,
  ConfigVersionPage,
  ConfigVersionResponse,
} from './config-versioning.types';
import { buildConfigApplyPlan, type ConfigApplyPlan } from './build-config-apply-plan';
import { describeConfigApplyContract } from './config-apply-contract';
import {
  configApplyDomainsForScopes,
  effectiveConfigVersioningScopes,
} from './config-versioning-scopes';
import { projectConfigSnapshotToScopes } from './project-config-snapshot-to-scopes';
import { diffConfigSnapshots } from './diff-config-snapshots';
import { executeConfigRollback } from './execute-config-rollback';
import { executeConfigShadow } from './execute-config-shadow';
import {
  configVersionPageLimit,
  readConfigVersionPageCursor,
  toConfigVersionPage,
  type ConfigVersionPageQuery,
} from './config-version-page';
import {
  assertConfigSnapshotWithinDiffBudget,
  readVerifiedConfigSnapshot,
} from './config-snapshot-integrity';
import { assertConfigSnapshotRetained } from './config-snapshot-redaction';
import { configSnapshotLimits } from './config-versioning.constants';
import { persistActivatedConfigVersion } from './persist-activated-config-version';
import { mapActiveVersionConflict } from './map-active-version-conflict';
import { retryConfigSettingsUpsertConflictOnce } from './retry-config-settings-upsert-conflict';
import {
  toConfigVersionDetailResponse,
  toConfigVersionResponse,
} from './to-config-version-response';
import { validateConfigSnapshot } from './validate-config-snapshot';

@Injectable()
export class ConfigVersioningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ConfigVersioningRepository,
    private readonly settingsService: SettingsService,
    @Inject(SETTINGS_REGISTRY) private readonly registry: SettingsRegistry,
    private readonly configurationLoader: ConfigVersioningConfigurationLoader,
    /**
     * W3.69 (`BA-config-versioning-17`): the durable post-commit invalidation the apply
     * schedules inside its own transaction. Optional for the specs and scripts that build
     * the service without a Nest container.
     */
    @Optional()
    private readonly cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>,
  ) {}

  async create(
    releaseNotes: string | undefined,
    actorUserId: string | null,
  ): Promise<ConfigVersionResponse> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    const snapshot = await collectConfigSnapshot(
      this.prisma,
      this.settingsService,
      configuration.scopes,
    );
    // W3.32 (`BA-config-versioning-08`): the number and the row are decided in one
    // transaction, under a lock, instead of `max+1` here and an insert there.
    const trimmedNotes = releaseNotes?.trim() || null;
    const created = await createConfigVersion(this.prisma, {
      snapshot,
      releaseNotes: trimmedNotes,
      createdByUserId: actorUserId,
      // W3.92 (`BA-config-versioning-19`): creation was the one irreversible-ish step
      // of the control plane that left no audit row - the author existed only as a
      // column, which the retention policy is allowed to anonymize. The entry is
      // written inside the creating transaction, so a version without its author is
      // not a state this database can reach.
      withinTransaction: (transaction, created) =>
        recordConfigVersionAudit(transaction, {
          action: auditLogActions.configVersionCreated,
          entityId: created.id,
          actorUserId,
          metadata: {
            version: created.version,
            status: 'DRAFT',
            hasReleaseNotes: trimmedNotes !== null,
          },
        }),
    });
    const record = await requireConfigVersionRecord(this.repository, created.id);
    return toConfigVersionResponse(record);
  }

  /**
   * W3.67 (`BA-config-versioning-15`): one page, and no snapshot parsing here.
   *
   * The old answer was the entire table, and every row was parsed before it was mapped -
   * so one malformed historical row failed the whole list (the operator saw an empty
   * screen and `INVALID_CONFIG_SNAPSHOT`), while a healthy installation paid for
   * hundreds of parses to render twenty-five rows. The page now carries the fingerprint
   * verdict per row (`snapshotIntegrity`), which is a fact about the row, not an excuse
   * to return its content.
   */
  async list(query: ConfigVersionPageQuery = {}): Promise<ConfigVersionPage> {
    await requireConfigVersioningEnabled(this.configurationLoader);
    const limit = configVersionPageLimit(query.limit);
    const beforeVersion = readConfigVersionPageCursor(query.cursor);
    const records = await this.repository.listPage({
      limit,
      beforeVersion,
      status: query.status ?? null,
    });
    const hasMore = records.length > limit;
    const page = hasMore ? records.slice(0, limit) : records;
    return toConfigVersionPage(
      page.map((record) => toConfigVersionResponse(record)),
      hasMore,
    );
  }

  async get(id: string): Promise<ConfigVersionDetailResponse> {
    await requireConfigVersioningEnabled(this.configurationLoader);
    const record = await requireConfigVersionRecord(this.repository, id);
    return toConfigVersionDetailResponse(
      record,
      readVerifiedConfigSnapshot(record),
    );
  }

  async diff(id: string, againstId: string): Promise<ChangeLogDiffPayload> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    const leftRecord = await requireConfigVersionRecord(this.repository, id);
    // W3.68 (`BA-config-versioning-16`): a diff of an expired snapshot would report the
    // whole estate as deleted. Both sides must still carry content.
    assertConfigSnapshotRetained(leftRecord);
    const left = readVerifiedConfigSnapshot(leftRecord);
    const rightRecord = await this.repository.findById(againstId);
    if (rightRecord === null) {
      throw new ConfigVersioningError(configVersioningErrorCodes.againstNotFound);
    }
    assertConfigSnapshotRetained(rightRecord);
    // W3.67: a diff carries both snapshots in full, so both are checked against the
    // budget and their own fingerprints before anything is serialized into a response.
    const right = readVerifiedConfigSnapshot(rightRecord);
    assertConfigSnapshotWithinDiffBudget(leftRecord);
    assertConfigSnapshotWithinDiffBudget(rightRecord);
    // W3.29: show the difference the activation would actually face. Domains out of
    // the effective scope are not applied, so listing their differences would
    // promise changes that cannot happen.
    const domains = configApplyDomainsForScopes(
      effectiveConfigVersioningScopes({
        snapshotScopes: left.scopes,
        configuredScopes: configuration.scopes,
      }),
    );
    const diff = diffConfigSnapshots(
      projectConfigSnapshotToScopes(left, domains),
      projectConfigSnapshotToScopes(right, domains),
    );
    if (diff.changes.length > configSnapshotLimits.diffMaxChanges) {
      throw new ConfigVersioningError(
        configVersioningErrorCodes.diffTooLarge,
        undefined,
        {
          changes: diff.changes.length,
          maxChanges: configSnapshotLimits.diffMaxChanges,
        },
      );
    }
    return diff;
  }

  /**
   * W3.28 (`BA-config-versioning-05`): the per-domain semantics the apply phase
   * really has, as data. Nothing installation-specific, so it needs no permission
   * beyond `configVersionRead` (the controller's class-level guard).
   */
  applyContract(): ReturnType<typeof describeConfigApplyContract> {
    return describeConfigApplyContract();
  }

  /**
   * W3.28: what activating this version would do, domain by domain, including the
   * rows it would **delete** and the rows it would skip. Read-only.
   */
  async applyPlan(id: string): Promise<ConfigApplyPlan> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    const record = await requireConfigVersionRecord(this.repository, id);
    const targetScopes = readVerifiedConfigSnapshot(record).scopes;
    const scopes = effectiveConfigVersioningScopes({
      snapshotScopes: targetScopes,
      configuredScopes: configuration.scopes,
    });
    const current = await collectConfigSnapshot(
      this.prisma,
      this.settingsService,
      configuration.scopes,
    );
    return buildConfigApplyPlan({
      record,
      current,
      registry: this.registry,
      configuration,
      scopes,
    });
  }

  async validate(
    id: string,
    /** W3.92 (`BA-config-versioning-19`): who asked, and therefore whose row it is. */
    actorUserId: string | null = null,
  ): Promise<{
    readonly valid: boolean;
    readonly errors: readonly ConfigValidationIssue[];
  }> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    const record = await requireConfigVersionRecord(this.repository, id);
    const snapshot = readVerifiedConfigSnapshot(record);
    const errors = validateConfigSnapshot(snapshot, this.registry, configuration);
    // The verdict is recorded against the status the row actually has, not a guess.
    let statusAfter = record.status;
    if (errors.length === 0 && record.status === 'DRAFT') {
      // W3.32 (`BA-config-versioning-09`): a compare-and-set, not a blind update.
      // Two operators validating the same draft used to both "succeed", and the
      // second response described a row state it had not written. If the CAS loses,
      // the other writer either promoted it too - which is the same outcome, so the
      // answer is idempotent - or moved it somewhere else, which is `CONFIG_STALE`.
      const promoted = await this.repository.transitionStatus(
        record.id,
        ['DRAFT'],
        'VALIDATED',
      );
      if (!promoted) {
        const current = await requireConfigVersionRecord(this.repository, record.id);
        if (current.status !== 'VALIDATED') {
          throw createConfigVersionStaleError({
            version: record.version,
            expectedStatus: 'DRAFT',
          });
        }
      }
      statusAfter = 'VALIDATED';
    }
    // W3.92 (`BA-config-versioning-19`): a validation verdict is an opinion that gates an
    // activation, and it was anonymous. The row records *that* it was asked for and what
    // it answered - the codes, capped, not the messages (which quote setting values).
    await recordConfigVersionAudit(this.prisma, {
      action: auditLogActions.configVersionValidated,
      entityId: record.id,
      actorUserId,
      metadata: {
        version: record.version,
        status: statusAfter,
        valid: errors.length === 0,
        issueCount: errors.length,
        codes: [...new Set(errors.map((issue) => String(issue.code)))].slice(0, 10),
      },
    });
    return { valid: errors.length === 0, errors };
  }

  async activate(
    id: string,
    reason: string | undefined,
    actorUserId: string | null,
    /**
     * W3.30 (`BA-config-versioning-03`): the break-glass acknowledgment, when the
     * operator sent one. Whether it is *enough* is decided by the gate, which also
     * needs `blockActivationOnError = false` and a SUPER_ADMIN actor.
     */
    request?: {
      readonly acknowledgeValidationErrors?: boolean;
      readonly actorIsSuperAdmin?: boolean;
    },
  ): Promise<ConfigVersionResponse> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    const normalizedReason = requireChangeReason(reason);
    const record = await requireConfigVersionRecord(this.repository, id);
    assertConfigVersionReadyForActivation(record.status);
    // W3.67: never activate content that no longer matches what was captured.
    const snapshot = readVerifiedConfigSnapshot(record);
    // W3.29 (`BA-config-versioning-06`): what this activation may touch - the
    // snapshot's own scope intersected with the configured one, so an installation
    // that versions `settings` only never replaces routing, and a package from
    // another environment does not apply domains this one does not manage.
    const scopes = effectiveConfigVersioningScopes({
      snapshotScopes: snapshot.scopes,
      configuredScopes: configuration.scopes,
    });
    const domains = configApplyDomainsForScopes(scopes);
    assertConfigActivationHasDomain(domains);
    // Both checks above are the fast, friendly refusal; the authoritative ones
    // happen under the activation lock inside the transaction (`W3.27`).
    const verdict = assertConfigActivationAllowed(
      snapshot,
      this.registry,
      configuration,
      scopes,
      request,
    );
    const validationBypass =
      verdict.waived.length === 0
        ? null
        : {
            issueCount: verdict.waived.length,
            codes: [...new Set(verdict.waived.map((issue) => issue.code))].sort(),
          };
    await retryConfigSettingsUpsertConflictOnce(() =>
      invalidateConfigurationCachesAfter(
        this.prisma.$transaction((transaction) =>
          persistActivatedConfigVersion(transaction, {
            candidateId: record.id,
            snapshot,
            previousStatus: 'VALIDATED',
            reason: normalizedReason,
            actorUserId,
            auditAction: 'config_version.activate',
            registry: this.registry,
            domains,
            validationBypass,
            // W3.64 (`BA-config-versioning-12`): the gate is asked inside the
            // transaction, where the candidate is read under the activation lock.
            requireAcceptedShadow: true,
            shadowConfiguration: configuration,
            cacheInvalidation: this.cacheInvalidation,
          }),
        ).catch((error: unknown) => {
          throw mapActiveVersionConflict(error);
        }),
      ),
    );
    return this.get(id);
  }

  async rollback(
    id: string,
    reason: string | undefined,
    actorUserId: string | null,
    targetVersionId?: string,
  ): Promise<ConfigVersionResponse> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    return executeConfigRollback({
      prisma: this.prisma,
      repository: this.repository,
      registry: this.registry,
      settingsService: this.settingsService,
      configuration,
      id,
      reason,
      actorUserId,
      targetVersionId,
      cacheInvalidation: this.cacheInvalidation,
    });
  }

  async shadow(id: string, actorUserId: string | null): Promise<ConfigShadowEvidence> {
    const configuration = await requireConfigVersioningEnabled(
      this.configurationLoader,
    );
    return executeConfigShadow({
      prisma: this.prisma,
      repository: this.repository,
      settingsService: this.settingsService,
      configuration,
      id,
      actorUserId,
    });
  }
}
