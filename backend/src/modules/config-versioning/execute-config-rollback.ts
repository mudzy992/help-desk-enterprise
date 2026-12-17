import { invalidateConfigurationCachesAfter } from '../settings/invalidate-configuration-caches';
import { PrismaService } from '../../common/prisma/prisma.service';
import { requireChangeReason } from '../change-log/require-change-reason';
import type { SettingsRegistry } from '../settings/settings.types';
import { SettingsService } from '../settings/settings.service';
import { buildRollbackSnapshot } from './build-rollback-snapshot';
import { createConfigVersionRow } from './create-config-version-row';
import { collectConfigSnapshot } from './collect-config-snapshot';
import {
  configVersioningErrorCodes,
} from './config-versioning.constants';
import {
  assertConfigActivationAllowed,
  requireConfigVersionRecord,
  resolveRollbackTarget,
} from './config-versioning-access';
import { ConfigVersioningError } from './config-versioning.error';
import { ConfigVersioningRepository } from './config-versioning.repository';
import type {
  ConfigVersionResponse,
  ConfigVersioningConfiguration,
} from './config-versioning.types';
import { readVerifiedConfigSnapshot } from './config-snapshot-integrity';
import { assertConfigSnapshotRetained } from './config-snapshot-redaction';
import { persistActivatedConfigVersion } from './persist-activated-config-version';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { mapActiveVersionConflict } from './map-active-version-conflict';
import { retryConfigSettingsUpsertConflictOnce } from './retry-config-settings-upsert-conflict';
import { assertConfigActivationHasDomain } from './assert-config-activation-has-domain';
import {
  configApplyDomainsForScopes,
  effectiveConfigVersioningScopes,
} from './config-versioning-scopes';
import { toConfigVersionDetailResponse } from './to-config-version-response';

export async function executeConfigRollback(input: {
  readonly prisma: PrismaService;
  readonly repository: ConfigVersioningRepository;
  readonly registry: SettingsRegistry;
  readonly settingsService: SettingsService;
  readonly configuration: ConfigVersioningConfiguration;
  readonly id: string;
  readonly reason: string | undefined;
  readonly actorUserId: string | null;
  readonly targetVersionId?: string;
  /** W3.69 (`BA-config-versioning-17`): see `persistActivatedConfigVersion`. */
  readonly cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>;
}): Promise<ConfigVersionResponse> {
  if (!input.configuration.allowRollback) {
    throw new ConfigVersioningError(configVersioningErrorCodes.rollbackDisabled);
  }
  const normalizedReason = requireChangeReason(input.reason);
  const current = await requireConfigVersionRecord(input.repository, input.id);
  if (current.status !== 'ACTIVE') {
    throw new ConfigVersioningError(configVersioningErrorCodes.notFound);
  }
  const target = await resolveRollbackTarget(
    input.prisma,
    input.repository,
    current,
    input.targetVersionId,
  );
  const currentSnapshot = await collectConfigSnapshot(
    input.prisma,
    input.settingsService,
    input.configuration.scopes,
  );
  // W3.68 (`BA-config-versioning-16`): the target may be older than the retention period,
  // in which case its content is gone - refuse by name instead of restoring an empty
  // estate over the live configuration.
  assertConfigSnapshotRetained(target);
  // W3.67: a rollback restores content, so the content must be the content.
  const snapshot = buildRollbackSnapshot(
    readVerifiedConfigSnapshot(target),
    target.version,
    new Date().toISOString(),
    currentSnapshot,
  );
  // W3.29 (`BA-config-versioning-06`): same effective scope as `activate`. The
  // rollback snapshot carries the target's scopes, so a settings-only version
  // rolled back on a wider installation still touches only settings.
  const scopes = effectiveConfigVersioningScopes({
    snapshotScopes: snapshot.scopes,
    configuredScopes: input.configuration.scopes,
  });
  const domains = configApplyDomainsForScopes(scopes);
  assertConfigActivationHasDomain(domains);
  assertConfigActivationAllowed(snapshot, input.registry, input.configuration, scopes);
  const activated = await retryConfigSettingsUpsertConflictOnce(() =>
    invalidateConfigurationCachesAfter(
      input.prisma
        .$transaction((transaction) =>
          persistActivatedConfigVersion(transaction, {
            // W3.32 (`BA-config-versioning-10`): the rollback row is created **inside**
            // the activation transaction, after the activation lock and before the
            // state machine is read. A failed apply therefore leaves nothing behind -
            // before, the row survived as an orphan `VALIDATED` version that looked
            // exactly like a rollback somebody had performed.
            //
            // It is created ready to be activated (`VALIDATED`), not `DRAFT`: the
            // snapshot was checked above, and a `DRAFT` could never be promoted
            // (`W3.27` re-reads the candidate and refuses anything but
            // `VALIDATED`/`SHADOW`).
            createCandidate: (transaction) =>
              createConfigVersionRow(transaction, {
                snapshot,
                releaseNotes: `Rollback of version ${current.version} to ${target.version}`,
                createdByUserId: input.actorUserId,
                status: 'VALIDATED',
              }),
            snapshot,
            previousStatus: 'ROLLED_BACK',
            reason: normalizedReason,
            actorUserId: input.actorUserId,
            auditAction: 'config_version.rollback',
            registry: input.registry,
            domains,
            cacheInvalidation: input.cacheInvalidation,
          }),
        )
        .catch((error: unknown) => {
          throw mapActiveVersionConflict(error);
        }),
    ),
  );
  const record = await requireConfigVersionRecord(input.repository, activated.id);
  return toConfigVersionDetailResponse(record, readVerifiedConfigSnapshot(record));
}
