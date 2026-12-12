import type { PrismaService } from '../../common/prisma/prisma.service';
import {
  configVersioningShadowSampleSize,
  configVersioningShadowWindowSize,
} from './config-versioning.constants';
import type { ConfigVersioningRepository } from './config-versioning.repository';
import type {
  ConfigShadowEvidence,
  ConfigVersioningConfiguration,
} from './config-versioning.types';
import { requireConfigVersionRecord } from './config-versioning-access';
import { readVerifiedConfigSnapshot } from './config-snapshot-integrity';
import { assertConfigSnapshotRetained } from './config-snapshot-redaction';
import { collectConfigSnapshot } from './collect-config-snapshot';
import { computeShadowDiff } from './compute-shadow-diff';
import {
  measureShadowCoverage,
  selectStratifiedShadowSample,
} from './shadow-sample';
import { evaluateShadowAcceptance } from './shadow-acceptance-policy';
import {
  assertConfigVersionShadowable,
  recordShadowEvidence,
} from './record-shadow-evidence';
import type { SettingsService } from '../settings/settings.service';
import { ConfigVersioningError } from './config-versioning.error';
import { configVersioningErrorCodes } from './config-versioning.constants';

/**
 * W3.64 (`BA-config-versioning-12`): the shadow run now has a past.
 *
 * It used to be a pure computation: read the candidate, read the active version, diff
 * the last 200 tickets, return the counters. Nothing was written — not the actor, not
 * the time, not the result, and never the `SHADOW` status that the enum and the
 * activation helper already understood. "We shadowed it before activating" was an
 * oral tradition.
 *
 * Now the run is an event: it evaluates the diff against an explicit acceptance
 * threshold and records the verdict on the version row (see `record-shadow-evidence`),
 * so an activation can ask for it and an auditor can read it.
 */
export async function executeConfigShadow(input: {
  readonly prisma: PrismaService;
  readonly repository: ConfigVersioningRepository;
  readonly settingsService: SettingsService;
  readonly configuration: ConfigVersioningConfiguration;
  readonly id: string;
  readonly actorUserId: string | null;
}): Promise<ConfigShadowEvidence> {
  if (!input.configuration.shadowModeEnabled) {
    throw new ConfigVersioningError(configVersioningErrorCodes.shadowDisabled);
  }
  const record = await requireConfigVersionRecord(input.repository, input.id);
  assertConfigVersionShadowable(record.status);
  // W3.67 (`BA-config-versioning-15`): the run compares live state with a snapshot that
  // still matches its fingerprint, and it never compares against a tampered baseline.
  // W3.68 (`BA-config-versioning-16`): a shadow run measures a candidate against a
  // baseline; an expired snapshot carries neither, so the run would report a mismatch
  // that is really a missing snapshot.
  assertConfigSnapshotRetained(record);
  const candidate = readVerifiedConfigSnapshot(record);
  const active = await input.repository.findActive();
  if (active !== null) assertConfigSnapshotRetained(active);
  const baseline =
    active === null
      ? await collectConfigSnapshot(
          input.prisma,
          input.settingsService,
          input.configuration.scopes,
        )
      : readVerifiedConfigSnapshot(active);
  // W3.91 (`BA-config-versioning-18`): the window is what the run *looks at*; the
  // sample is what it *judges*, and it is stratified so a scarce combination is not
  // drowned by a busy one. `id` is the tie-break: `createdAt` alone is not a total
  // order, and a stored run has to be reproducible from the same rows.
  const window = await input.prisma.ticket.findMany({
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: configVersioningShadowWindowSize,
    select: { originUnitId: true, serviceId: true, priority: true },
  });
  const tickets = selectStratifiedShadowSample(window, configVersioningShadowSampleSize);
  const coverage = measureShadowCoverage(window, tickets);
  const diff = computeShadowDiff(baseline, candidate, tickets);
  const evidence = evaluateShadowAcceptance({
    diff,
    coverage,
    maxMismatchRatio: input.configuration.shadowMaxMismatchRatio,
    minCoverageRatio: input.configuration.shadowMinCoverageRatio,
    runAt: new Date(),
    actorUserId: input.actorUserId,
  });
  await recordShadowEvidence(input.prisma, {
    versionId: record.id,
    version: record.version,
    status: record.status,
    evidence,
  });
  return evidence;
}
