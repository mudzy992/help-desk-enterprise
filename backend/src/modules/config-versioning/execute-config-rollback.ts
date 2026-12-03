import { invalidateConfigurationCachesAfter } from '../settings/invalidate-configuration-caches';
import { PrismaService } from '../../common/prisma/prisma.service';
import { requireChangeReason } from '../change-log/require-change-reason';
import type { SettingsRegistry } from '../settings/settings.types';
import { SettingsService } from '../settings/settings.service';
import { buildRollbackSnapshot } from './build-rollback-snapshot';
import { collectConfigSnapshot } from './collect-config-snapshot';
import {
  configVersioningErrorCodes,
  configVersioningShadowSampleSize,
} from './config-versioning.constants';
import {
  assertConfigActivationAllowed,
  requireConfigVersionRecord,
  resolveRollbackTarget,
} from './config-versioning-access';
import { ConfigVersioningError } from './config-versioning.error';
import { ConfigVersioningRepository } from './config-versioning.repository';
import type {
  ConfigShadowDiff,
  ConfigVersionResponse,
  ConfigVersioningConfiguration,
} from './config-versioning.types';
import { computeShadowDiff } from './compute-shadow-diff';
import { parseConfigSnapshot } from './parse-config-snapshot';
import { persistActivatedConfigVersion } from './persist-activated-config-version';
import { mapActiveVersionConflict } from './map-active-version-conflict';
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
  const snapshot = buildRollbackSnapshot(
    parseConfigSnapshot(target.snapshot),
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
  // W3.27: the row is created **ready to be activated**, not `DRAFT`. The snapshot
  // above is checked by `assertConfigActivationAllowed` before this line, and
  // `persistActivatedConfigVersion` now re-reads the candidate under the activation
  // lock and refuses anything that is not `VALIDATED`/`SHADOW` - a rollback that
  // created its own `DRAFT` could therefore never activate it, and the endpoint
  // answered `CONFIG_VALIDATION_FAILED`. That is finding `-10` (a rollback version
  // is born outside the transaction) showing its first symptom; moving the create
  // into the transaction stays open, the status does not.
  const created = await input.repository.create({
    version: await input.repository.nextVersionNumber(),
    snapshot,
    releaseNotes: `Rollback of version ${current.version} to ${target.version}`,
    createdByUserId: input.actorUserId,
    status: 'VALIDATED',
  });
  await invalidateConfigurationCachesAfter(
    input.prisma
      .$transaction((transaction) =>
        persistActivatedConfigVersion(transaction, {
          candidateId: created.id,
          snapshot,
          previousStatus: 'ROLLED_BACK',
          reason: normalizedReason,
          actorUserId: input.actorUserId,
          auditAction: 'config_version.rollback',
          registry: input.registry,
          domains,
        }),
      )
      .catch((error: unknown) => {
        throw mapActiveVersionConflict(error);
      }),
  );
  const record = await requireConfigVersionRecord(input.repository, created.id);
  return toConfigVersionDetailResponse(record, parseConfigSnapshot(record.snapshot));
}

export async function executeConfigShadow(input: {
  readonly prisma: PrismaService;
  readonly repository: ConfigVersioningRepository;
  readonly settingsService: SettingsService;
  readonly configuration: ConfigVersioningConfiguration;
  readonly id: string;
}): Promise<ConfigShadowDiff> {
  if (!input.configuration.shadowModeEnabled) {
    throw new ConfigVersioningError(configVersioningErrorCodes.shadowDisabled);
  }
  const candidate = parseConfigSnapshot(
    (await requireConfigVersionRecord(input.repository, input.id)).snapshot,
  );
  const active = await input.repository.findActive();
  const baseline =
    active === null
      ? await collectConfigSnapshot(
          input.prisma,
          input.settingsService,
          input.configuration.scopes,
        )
      : parseConfigSnapshot(active.snapshot);
  const tickets = await input.prisma.ticket.findMany({
    orderBy: { createdAt: 'desc' },
    take: configVersioningShadowSampleSize,
    select: { originUnitId: true, serviceId: true, priority: true },
  });
  return computeShadowDiff(baseline, candidate, tickets);
}
