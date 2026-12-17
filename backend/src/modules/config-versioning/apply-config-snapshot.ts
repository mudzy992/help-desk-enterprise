import { Logger } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import type { SettingsRegistry } from '../settings/settings.types';
import { getRequestId } from '../../common/request-context/request-context.storage';
import { formatExceptionStackForLog } from '../../common/logging/describe-exception';
import { redactAndBoundLogText } from '../../common/logging/log-redaction';
import {
  applyCatalogSnapshot,
  assertCatalogSnapshotCurrent,
} from './apply-catalog-snapshot';
import { loadCurrentServiceLifecycleConfiguration } from './load-current-service-lifecycle-configuration';
import { applyRoutingSnapshot } from './apply-routing-snapshot';
import { applySettingsSnapshot } from './apply-settings-snapshot';
import { applySlaSnapshot } from './apply-sla-snapshot';
import { applyTemplatesSnapshot } from './apply-templates-snapshot';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigSettingsUpsertConflictError } from './config-settings-upsert-conflict';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigSnapshot } from './config-versioning.types';
import { validateMandatoryConfigSnapshot } from './validate-config-snapshot';
import {
  configApplyDomains,
  type ConfigApplyDomain,
} from './config-apply-contract';
import { isConfigApplyDomainInScope } from './config-versioning-scopes';
import { verifyAppliedConfigSnapshot } from './verify-applied-config-snapshot';
import { findUnappliedSnapshotRows } from './find-unapplied-snapshot-rows';

const logger = new Logger('ConfigVersionApply');

export async function applyConfigSnapshot(
  transaction: Prisma.TransactionClient,
  snapshot: ConfigSnapshot,
  registry: SettingsRegistry,
  audit: { readonly reason: string; readonly actorUserId: string | null },
  /**
   * W3.29 (`BA-config-versioning-06`): the domains this activation may touch. Omitted
   * means "all of them" for callers that are not an activation (the apply specs and
   * the in-memory doubles); every activation passes the effective scope set.
   */
  options?: { readonly domains?: readonly ConfigApplyDomain[] },
): Promise<ConfigSnapshot> {
  const domains = options?.domains ?? configApplyDomains;
  const inScope = (domain: ConfigApplyDomain): boolean =>
    isConfigApplyDomainInScope(domains, domain);
  const mandatoryIssues = validateMandatoryConfigSnapshot(snapshot);
  if (mandatoryIssues.length > 0) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.validationFailed,
      mandatoryIssues,
    );
  }
  // Out-of-scope domains are **not touched at all** - not written, and above all
  // not replaced: `routing` is a replace domain, so applying an empty routing
  // section from a settings-only snapshot would delete every rule in the database.
  const currentLifecycleConfiguration = inScope('catalog')
    ? await loadCurrentServiceLifecycleConfiguration(transaction, registry)
    : null;
  if (inScope('catalog')) {
    await assertCatalogSnapshotCurrent(transaction, snapshot);
  }
  if (inScope('settings')) {
    await applyPhase('settings', () => applySettingsSnapshot(transaction, snapshot, registry));
  }
  if (inScope('sla')) {
    await applyPhase('sla', () => applySlaSnapshot(transaction, snapshot));
  }
  const appliedCatalog =
    currentLifecycleConfiguration === null
      ? {}
      : await applyPhase('catalog', () =>
          applyCatalogSnapshot(transaction, snapshot, currentLifecycleConfiguration),
        );
  if (inScope('routing')) {
    await applyPhase('routing', () => applyRoutingSnapshot(transaction, snapshot));
  }
  const appliedTemplates = inScope('templates')
    ? await applyPhase('templates', () =>
        applyTemplatesSnapshot(transaction, snapshot, audit),
      )
    : undefined;
  const applied: ConfigSnapshot = {
    ...snapshot,
    ...appliedCatalog,
    ...(appliedTemplates === undefined ? {} : { templates: appliedTemplates }),
  };
  // W3.33 (`BA-config-versioning-11`): parity alone cannot notice a row that the
  // apply silently dropped - it compares applied against live, and both sides are
  // missing it. Ask the question parity cannot: is everything the snapshot carried
  // present in what the apply produced? A gap rolls the transaction back with
  // `CONFIG_APPLY_INCOMPLETE` naming the rows, instead of promoting a version that
  // holds less configuration than it claims.
  const unapplied = findUnappliedSnapshotRows(snapshot, applied, domains);
  if (unapplied.length > 0) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.applyIncomplete,
      unapplied.slice(0, 50).map((row) => ({
        code: row.code,
        path: row.path,
        message: 'The snapshot carries this row, but the apply did not write it',
      })),
      { domainCount: new Set(unapplied.map((row) => row.domain)).size },
    );
  }
  // W3.28 (`BA-config-versioning-05`): the last step is the one that makes ACTIVE
  // mean something. Read every domain back through this same transaction and
  // compare it with what was just written; a difference rolls the whole apply back
  // instead of committing a version whose snapshot the database does not match.
  await verifyAppliedConfigSnapshot(transaction, {
    snapshot: applied,
    registry,
    domains,
  });
  return applied;
}

async function applyPhase<T>(
  phase: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const requestId = getRequestId() ?? 'unavailable';
    const settingConflict =
      error instanceof ConfigSettingsUpsertConflictError ? error : null;
    const detail = formatExceptionStackForLog(
      settingConflict?.originalError ?? error,
    );
    const settingConflictDetails =
      settingConflict === null
        ? ''
        : ` settingKey=${redactAndBoundLogText(settingConflict.settingKey, 128).replace(/[\r\n\t]/g, ' ')} ` +
          `settingsLockAcquired=${settingConflict.settingsLockAcquired} ` +
          `settingsRevision=${settingConflict.settingsRevision.toString()}`;
    // Keep the diagnostic in the primary message. Nest's ConsoleLogger may treat
    // a trailing string argument as logger context and omit the exception detail.
    logger.error(
      `requestId=${requestId} config_version_apply_failed phase=${phase}${settingConflictDetails}\n${detail}`,
    );
    if (error instanceof ConfigVersioningError) {
      throw error;
    }
    throw new ConfigVersioningError(configVersioningErrorCodes.applyFailed);
  }
}
