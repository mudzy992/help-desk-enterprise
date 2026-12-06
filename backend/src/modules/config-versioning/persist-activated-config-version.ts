import type { Prisma } from '../../generated/prisma/client';
import type { SettingsRegistry } from '../settings/settings.types';
import { applyConfigSnapshot } from './apply-config-snapshot';
import { assertConfigVersionReadyForActivation } from './assert-config-version-ready-for-activation';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigVersionStaleError } from './config-version-stale';
import type { ConfigSnapshot } from './config-versioning.types';
import { lockConfigActivation } from './lock-config-activation';
import { computeConfigSnapshotIntegrity } from './config-snapshot-integrity';
import type { ConfigApplyDomain } from './config-apply-contract';
import { assertShadowEvidenceAccepted } from './assert-shadow-evidence-accepted';
import type { ConfigVersioningConfiguration } from './config-versioning.types';
import { recordConfigVersionAudit } from './record-config-version-audit';
import { recordConfigVersionChange } from './record-config-version-change';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import {
  bumpSettingsRevision,
  readSettingsRevision,
  settingsRevisionNumber,
} from '../settings/settings-revision';
import { scheduleConfigurationInvalidation } from './configuration-invalidation';

/**
 * W3.27 (`BA-config-versioning-04`): move the state machine exactly once.
 *
 * Before this, `activate` and `rollback` read the candidate, the snapshot and the
 * current ACTIVE version **outside** the transaction, then wrote three rows inside
 * it. Two activations could therefore each believe they were the only one:
 *
 * - both promote their own candidate -> two ACTIVE rows (nothing in the database
 *   disagreed), and `findActive()` (`findFirst`) starts returning either one;
 * - both demote the same previous version -> the winner's predecessor is marked
 *   superseded by an activation that never happened for it;
 * - the same version activated twice -> both pass the "not active yet" check they
 *   read before the transaction, and the second silently overwrites the first.
 *
 * Now everything that decides is read **after** the activation lock, inside the
 * transaction, and the promotion itself is a compare-and-set on the status that
 * was read there. If it does not match, nothing is written and the caller gets
 * `CONFIG_STALE` (409) - "somebody else activated something, look again" - which
 * is what a second administrator needs to be told. The unique index added by
 * `20271206100000_w327_single_active_config_version` is the last line: even a
 * writer that never took the lock cannot store a second ACTIVE row.
 */
export async function persistActivatedConfigVersion(
  transaction: Prisma.TransactionClient,
  input: {
    /**
     * W3.32 (`BA-config-versioning-10`): the row may be created **inside** this
     * transaction instead of before it. A rollback used to insert its own version
     * row first and only then open the transaction; if the apply failed, the row
     * stayed behind as an orphan `VALIDATED` version nobody had asked for. Exactly
     * one of `candidateId` / `createCandidate` must be given.
     */
    readonly candidateId?: string;
    readonly createCandidate?: (
      transaction: Prisma.TransactionClient,
    ) => Promise<{ readonly id: string; readonly version: number }>;
    readonly snapshot: ConfigSnapshot;
    /** Status the previous ACTIVE version moves to (`VALIDATED`/`ROLLED_BACK`). */
    readonly previousStatus: 'VALIDATED' | 'ROLLED_BACK';
    readonly reason: string;
    readonly actorUserId: string | null;
    readonly auditAction: string;
    readonly registry: SettingsRegistry;
    /**
     * W3.29 (`BA-config-versioning-06`): the domains this activation may write.
     * Computed from the snapshot's scope intersected with the configured one, so an
     * out-of-scope domain is never replaced by a snapshot that does not carry it.
     */
    readonly domains: readonly ConfigApplyDomain[];
    /**
     * W3.30 (`BA-config-versioning-03`): what a break-glass activation chose to
     * ignore. `null` for every ordinary activation; the audit metadata records the
     * count and the issue codes (never the messages, which quote configuration
     * values).
     */
    readonly validationBypass?: {
      readonly issueCount: number;
      readonly codes: readonly string[];
    } | null;
    /**
     * W3.64 (`BA-config-versioning-12`): forward activations ask for the shadow gate;
     * rollback does not. A rollback is the path taken when the activated state is the
     * problem - demanding a shadow run for the version that restores the old state
     * would put a workflow in front of the emergency exit.
     */
    readonly requireAcceptedShadow?: boolean;
    readonly shadowConfiguration?: ConfigVersioningConfiguration;
    /**
     * W3.69 (`BA-config-versioning-17`): owns the durable post-commit invalidation.
     * Optional for the specs, scripts and the CLI that build the writer without a Nest
     * container; absent means "no durable notice from this caller", never a failed apply.
     */
    readonly cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>;
  },
): Promise<{
  readonly id: string;
  readonly version: number;
  /** `ConfigRevision` this apply committed (W3.69). */
  readonly configurationRevision: number;
}> {
  // Lock order is fixed: activation first, then the version-number lock that
  // `createCandidate` takes (`W3.32`). Never the other way round.
  await lockConfigActivation(transaction);

  if ((input.candidateId === undefined) === (input.createCandidate === undefined)) {
    throw new Error(
      'persistActivatedConfigVersion needs exactly one of candidateId or createCandidate',
    );
  }
  const created =
    input.createCandidate === undefined
      ? undefined
      : await input.createCandidate(transaction);
  const candidateId = created?.id ?? input.candidateId;
  const candidate = await transaction.configVersion.findUnique({
    where: { id: candidateId },
    select: { id: true, version: true, status: true, shadowResult: true },
  });
  if (candidate === null) {
    throw new ConfigVersioningError(configVersioningErrorCodes.notFound);
  }
  if (candidate.status === 'ACTIVE') {
    throw new ConfigVersioningError(configVersioningErrorCodes.alreadyActive);
  }
  assertConfigVersionReadyForActivation(candidate.status);
  // W3.64 (`BA-config-versioning-12`): when shadow mode is enforced, the allowed
  // statuses are not enough - the version must carry an accepted shadow run. Read
  // here, under the activation lock: evidence is written by the shadow run and by
  // nothing else, and a snapshot never changes after the row exists, so what the run
  // left on this row describes exactly what is about to be applied.
  if (input.requireAcceptedShadow === true) {
    if (input.shadowConfiguration === undefined) {
      // A caller that asks for the gate without handing over the configuration would
      // otherwise skip it silently - the one failure mode this package is about.
      throw new Error(
        'persistActivatedConfigVersion needs shadowConfiguration when requireAcceptedShadow is set',
      );
    }
    assertShadowEvidenceAccepted(candidate, input.shadowConfiguration);
  }

  // Under the lock this is the real state of the machine, not a snapshot of it.
  const previousActive = await transaction.configVersion.findFirst({
    where: { status: 'ACTIVE' },
    select: { id: true, version: true },
  });

  const appliedSnapshot = await applyConfigSnapshot(
    transaction,
    input.snapshot,
    input.registry,
    { reason: input.reason, actorUserId: input.actorUserId },
    { domains: input.domains },
  );

  if (previousActive !== null) {
    await transaction.configVersion.update({
      where: { id: previousActive.id },
      data: { status: input.previousStatus },
    });
  }

  // W3.67 added the snapshot fingerprint; this write replaces the snapshot, so it has
  // to move the fingerprint with it. Until 2026-12-06 it did not, and that is the whole
  // `CONFIG_SNAPSHOT_CORRUPTED` story of daily CI run 47628140588:
  //
  //   apply returns `applied` = the candidate snapshot *plus* what the apply
  //   materialised (`catalog` entity-set hash, template ids, ...). The row was
  //   promoted with that content but kept the hash of the candidate, so the ACTIVE
  //   row no longer matched its own fingerprint — and `executeConfigShadow` verifies
  //   the ACTIVE row as the baseline, so *every later* shadow/activation answered 409
  //   "modified outside this application" until an operator intervened. It only
  //   surfaced when a concurrent spec had changed the catalog/templates between
  //   capture and activation, i.e. exactly when `applied !== snapshot` — which is why
  //   it looked like flakiness for weeks.
  //
  // The fingerprint is computed from the snapshot this statement stores, in the same
  // statement, so the invariant "a row matches what was written" holds by construction.
  const appliedIntegrity = computeConfigSnapshotIntegrity(appliedSnapshot);
  // Compare-and-set on the status read above: a stale decision writes nothing.
  const promoted = await transaction.configVersion.updateMany({
    where: { id: candidate.id, status: candidate.status },
    data: {
      status: 'ACTIVE',
      activatedAt: new Date(),
      snapshot: appliedSnapshot as unknown as Prisma.InputJsonValue,
      snapshotHash: appliedIntegrity.hash,
      snapshotBytes: appliedIntegrity.bytes,
    },
  });
  if (promoted.count !== 1) {
    throw createConfigVersionStaleError({
      version: candidate.version,
      expectedStatus: candidate.status,
    });
  }

  // `before` cannot be `{}`: this row is an **update** of the candidate, and the
  // change-log recorder (W3.19) refuses an update that has no state on either
  // side (`DIFF_CONTRADICTS_ACTION`). It used to pass `{}` here, which made every
  // activation in a real deployment answer 500 while unit tests stayed green —
  // nothing in this module's tests reached the recorder. The honest pair is the
  // snapshot the candidate carried (what activation was asked for) and the
  // snapshot that was actually written, so the diff is exactly the materialisation
  // the apply phase performed.
  await recordConfigVersionChange(transaction, {
    entityId: candidate.id,
    reason: input.reason,
    actorUserId: input.actorUserId,
    action: 'update',
    before: input.snapshot,
    after: appliedSnapshot,
  });
  /*
    W3.69 (`BA-config-versioning-17`): one configuration revision per apply, whichever
    domains it wrote. A settings-only apply already moved it (`applySettingsSnapshot`,
    `W3.25`); a routing/SLA/catalog/templates apply changed no `AppSetting` row, so
    without this bump the counter would still name the previous configuration and every
    instance would keep answering "you are up to date" about an estate that just changed.
  */
  if (!input.domains.includes('settings')) {
    await bumpSettingsRevision(transaction);
  }
  const configurationRevision = settingsRevisionNumber(
    await readSettingsRevision(transaction),
  );
  // Same transaction as the configuration: the notice is owed from the instant the
  // change is visible, and a restart between commit and delivery cannot lose it.
  await scheduleConfigurationInvalidation(transaction, {
    cacheInvalidation: input.cacheInvalidation,
    revision: configurationRevision,
    domains: input.domains,
  });
  await recordConfigVersionAudit(transaction, {
    action: input.auditAction,
    entityId: candidate.id,
    actorUserId: input.actorUserId,
    metadata: {
      reason: input.reason,
      version: candidate.version,
      rollbackOfVersion: input.snapshot.rollbackOfVersion,
      previouslyActiveVersion: previousActive?.version ?? null,
      configurationRevision,
      ...(input.validationBypass ? { validationBypass: input.validationBypass } : {}),
    },
  });
  return {
    id: candidate.id,
    version: candidate.version,
    configurationRevision,
  };
}
