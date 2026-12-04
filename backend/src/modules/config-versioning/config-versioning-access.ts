import { PrismaService } from '../../common/prisma/prisma.service';
import type { SettingsRegistry } from '../settings/settings.types';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningConfigurationLoader } from './config-versioning-configuration.loader';
import { ConfigVersioningError } from './config-versioning.error';
import { ConfigVersioningRepository } from './config-versioning.repository';
import type {
  ConfigSnapshot,
  ConfigValidationIssue,
  ConfigVersioningConfiguration,
} from './config-versioning.types';
import {
  validateConfigSnapshot,
  validateMandatoryConfigSnapshot,
} from './validate-config-snapshot';
import type { ConfigVersionRecord } from './to-config-version-response';

export async function requireConfigVersioningEnabled(
  loader: ConfigVersioningConfigurationLoader,
): Promise<ConfigVersioningConfiguration> {
  const configuration = await loader.load();
  if (!configuration.enabled) {
    throw new ConfigVersioningError(configVersioningErrorCodes.disabled);
  }
  return configuration;
}

export async function requireConfigVersionRecord(
  repository: ConfigVersioningRepository,
  id: string,
): Promise<ConfigVersionRecord> {
  const record = await repository.findById(id);
  if (record === null) {
    throw new ConfigVersioningError(configVersioningErrorCodes.notFound);
  }
  return record;
}

export type ConfigActivationRequest = {
  /**
   * W3.30 (`BA-config-versioning-03`): the operator's per-request acknowledgment.
   * Only meaningful together with `blockActivationOnError = false` **and** a
   * SUPER_ADMIN actor - see `assertConfigActivationAllowed`.
   */
  readonly acknowledgeValidationErrors?: boolean;
  readonly actorIsSuperAdmin?: boolean;
};

export type ConfigActivationVerdict = {
  /** Every issue found; empty means the snapshot is clean. */
  readonly issues: readonly ConfigValidationIssue[];
  /** The subset no acknowledgment can waive. */
  readonly blocking: readonly ConfigValidationIssue[];
  /** True when the installation has deliberately opened the escape hatch. */
  readonly breakGlassAvailable: boolean;
  /** The issues this activation actually waived; empty for a normal activation. */
  readonly waived: readonly ConfigValidationIssue[];
};

/**
 * W3.30 (`BA-config-versioning-03`): validation is a gate, and the gate has exactly
 * one door.
 *
 * Before this, two switches silently removed the check: `validationEnabled = false`
 * made `validateConfigSnapshot` skip every domain rule, so `validate` promoted the
 * DRAFT to VALIDATED and activation saw zero errors; and
 * `blockActivationOnError = false` let activation proceed with the errors it had
 * found. Either one turned a destructive apply into an unverified one.
 *
 * Now: the mandatory rules always block, every domain rule always runs, and the
 * only way past a real issue is a break-glass activation that needs **all three**
 * of: the installation has set `blockActivationOnError = false`, the caller is a
 * SUPER_ADMIN, and the request carries an explicit `acknowledgeValidationErrors`
 * acknowledgment. What was acknowledged is written into the audit metadata
 * (`validationBypass`), so it is reviewable after the fact.
 */
export function assertConfigActivationAllowed(
  snapshot: ConfigSnapshot,
  registry: SettingsRegistry,
  configuration: ConfigVersioningConfiguration,
  // W3.29: validation follows the same effective scope as the apply.
  scopes?: readonly string[],
  request?: ConfigActivationRequest,
): ConfigActivationVerdict {
  const blocking = validateMandatoryConfigSnapshot(snapshot, scopes);
  const issues = validateConfigSnapshot(snapshot, registry, configuration, scopes);
  const domainIssues = issues.filter((issue) => !blocking.includes(issue));
  const breakGlassAvailable = configuration.blockActivationOnError === false;

  if (blocking.length > 0) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.validationFailed,
      issues,
      { reason: 'mandatory-rule-violated', waivable: false },
    );
  }
  if (domainIssues.length === 0) {
    return { issues, blocking, breakGlassAvailable, waived: [] };
  }
  const breakGlass =
    breakGlassAvailable &&
    request?.actorIsSuperAdmin === true &&
    request?.acknowledgeValidationErrors === true;
  if (!breakGlass) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.validationFailed,
      issues,
      {
        reason: breakGlassAvailable
          ? 'break-glass-required'
          : 'validation-blocked',
        waivable: breakGlassAvailable,
      },
    );
  }
  return { issues, blocking, breakGlassAvailable, waived: domainIssues };
}

export async function resolveRollbackTarget(
  prisma: PrismaService,
  repository: ConfigVersioningRepository,
  current: ConfigVersionRecord,
  targetVersionId: string | undefined,
): Promise<ConfigVersionRecord> {
  if (targetVersionId !== undefined) {
    const target = await requireConfigVersionRecord(repository, targetVersionId);
    if (target.id === current.id) {
      throw new ConfigVersioningError(configVersioningErrorCodes.alreadyActive);
    }
    return target;
  }
  const previous = await prisma.configVersion.findFirst({
    where: {
      id: { not: current.id },
      activatedAt: { not: null },
      status: { in: ['VALIDATED', 'ROLLED_BACK'] },
    },
    orderBy: { activatedAt: 'desc' },
  });
  if (previous === null) {
    throw new ConfigVersioningError(configVersioningErrorCodes.noPreviousVersion);
  }
  return previous;
}
