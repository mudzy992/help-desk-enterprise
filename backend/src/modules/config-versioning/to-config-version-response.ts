import type { ConfigVersionStatus } from '../../generated/prisma/enums';
import { readShadowEvidence } from './assert-shadow-evidence-accepted';
import { readConfigSnapshotSummary } from './config-snapshot-integrity';
import type {
  ConfigShadowEvidence,
  ConfigSnapshot,
  ConfigVersionDetailResponse,
  ConfigVersionResponse,
} from './config-versioning.types';

export type ConfigVersionRecord = {
  readonly id: string;
  readonly version: number;
  readonly status: ConfigVersionStatus;
  readonly snapshot: unknown;
  readonly releaseNotes: string | null;
  readonly createdByUserId: string | null;
  readonly activatedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly importMeta?: unknown;
  /** W3.64 (`BA-config-versioning-12`): the recorded shadow run, when there is one. */
  readonly shadowedAt?: Date | null;
  readonly shadowedByUserId?: string | null;
  readonly shadowResult?: unknown;
  /** W3.67 (`BA-config-versioning-15`): fingerprint of the stored snapshot. */
  readonly snapshotHash?: string | null;
  readonly snapshotBytes?: number | null;
  /**
   * W3.68 (`BA-config-versioning-16`): when the retention policy emptied the snapshot.
   * The row keeps its skeleton; the content it described is gone.
   */
  readonly snapshotRedactedAt?: Date | null;
};

/**
 * W3.64 (`BA-config-versioning-12`): the screen shows the run the database recorded,
 * not only the one this tab happened to compute. Read defensively - the column is JSON
 * and an older release could have written a shape this one does not know.
 */
function readRecordedShadow(record: ConfigVersionRecord): ConfigShadowEvidence | null {
  const evidence = readShadowEvidence(record.shadowResult ?? null);
  if (evidence === null || record.shadowedAt == null) return null;
  const raw = record.shadowResult as Record<string, unknown>;
  return {
    sampleSize: evidence.sampleSize,
    routingGroupMismatches: typeof raw.routingGroupMismatches === 'number' ? raw.routingGroupMismatches : 0,
    slaRuleMismatches: typeof raw.slaRuleMismatches === 'number' ? raw.slaRuleMismatches : 0,
    ticketsWithMismatch: evidence.ticketsWithMismatch,
    runAt: evidence.runAt,
    actorUserId: typeof raw.actorUserId === 'string' ? raw.actorUserId : (record.shadowedByUserId ?? null),
    mismatchRatio: evidence.mismatchRatio,
    maxMismatchRatio: evidence.maxMismatchRatio,
    policyVersion: typeof raw.policyVersion === 'number' ? raw.policyVersion : 0,
    accepted: evidence.accepted,
    reason:
      raw.reason === 'no-sample' || raw.reason === 'mismatch-ratio' || raw.reason === 'coverage'
        ? raw.reason
        : 'accepted',
    // W3.91 (`BA-config-versioning-18`): a run recorded before coverage existed reports
    // **zero** coverage rather than an invented one - it proves nothing about the
    // configuration space, and `policyVersion` 1 says why.
    coverage: readRecordedCoverage(raw.coverage, evidence.sampleSize),
    minCoverageRatio:
      typeof raw.minCoverageRatio === 'number' && Number.isFinite(raw.minCoverageRatio)
        ? raw.minCoverageRatio
        : 0,
  };
}

function readRecordedCoverage(value: unknown, sampleSize: number): ConfigShadowEvidence['coverage'] {
  const zero = { strata: 0, covered: 0, ratio: 0 };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {
      windowSize: sampleSize,
      strata: 0,
      coveredStrata: 0,
      ratio: 0,
      dimensions: { originUnit: zero, service: zero, priority: zero },
    };
  }
  const row = value as Record<string, unknown>;
  const readDimension = (
    dimension: unknown,
  ): ConfigShadowEvidence['coverage']['dimensions']['priority'] => {
    if (dimension === null || typeof dimension !== 'object' || Array.isArray(dimension)) {
      return zero;
    }
    const entry = dimension as Record<string, unknown>;
    return {
      strata: typeof entry.strata === 'number' ? entry.strata : 0,
      covered: typeof entry.covered === 'number' ? entry.covered : 0,
      ratio: typeof entry.ratio === 'number' ? entry.ratio : 0,
    };
  };
  const dimensions =
    row.dimensions !== null && typeof row.dimensions === 'object' && !Array.isArray(row.dimensions)
      ? (row.dimensions as Record<string, unknown>)
      : {};
  return {
    windowSize: typeof row.windowSize === 'number' ? row.windowSize : sampleSize,
    strata: typeof row.strata === 'number' ? row.strata : 0,
    coveredStrata: typeof row.coveredStrata === 'number' ? row.coveredStrata : 0,
    ratio: typeof row.ratio === 'number' ? row.ratio : 0,
    dimensions: {
      originUnit: readDimension(dimensions.originUnit),
      service: readDimension(dimensions.service),
      priority: readDimension(dimensions.priority),
    },
  };
}

function readImportedFrom(value: unknown): ConfigVersionResponse['importedFrom'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const meta = value as Record<string, unknown>;
  return {
    sourceEnvironment: typeof meta.sourceEnvironment === 'string' ? meta.sourceEnvironment : '',
    sourceVersion: typeof meta.sourceVersion === 'number' ? meta.sourceVersion : 0,
    exportedAt: typeof meta.exportedAt === 'string' ? meta.exportedAt : '',
    signature: typeof meta.signature === 'string' ? meta.signature : 'unsigned',
  };
}

/**
 * W3.67 (`BA-config-versioning-15`): the summary is read from the row itself, so a list
 * page never has to parse (or trust) the snapshot it does not return, and a corrupt row
 * is reported as such instead of failing the request.
 */
export function toConfigVersionResponse(record: ConfigVersionRecord): ConfigVersionResponse {
  const summary = readConfigSnapshotSummary(record);
  return {
    id: record.id,
    version: record.version,
    status: record.status,
    releaseNotes: record.releaseNotes,
    createdByUserId: record.createdByUserId,
    activatedAt: record.activatedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    rollbackOfVersion: summary.rollbackOfVersion,
    shadow: readRecordedShadow(record),
    importedFrom: readImportedFrom(record.importMeta),
    snapshotIntegrity: summary.integrity,
    snapshotBytes: summary.bytes,
    snapshotRedactedAt: record.snapshotRedactedAt?.toISOString() ?? null,
  };
}

export function toConfigVersionDetailResponse(
  record: ConfigVersionRecord,
  snapshot: ConfigSnapshot,
): ConfigVersionDetailResponse {
  return {
    ...toConfigVersionResponse(record),
    snapshot,
  };
}
