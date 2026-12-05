import { retentionRedactionMarker } from '../privacy/retention/retention-markers';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigSnapshot } from './config-versioning.types';

/**
 * W3.68 (`BA-config-versioning-16`): retention for the content a `ConfigVersion` carries.
 *
 * A version row is the audit trail of a configuration decision, and it holds three
 * copies of the same content: the snapshot itself (settings values — including the SMTP
 * and inbound passwords and the captcha/webhook secrets, service names, form schemas,
 * template bodies, playbook instructions, SLA calendars with holidays), the `ChangeLog`
 * replica written next to it (reason plus the full before/after snapshot) and the
 * `importMeta` of a package import (`stepUp` identity, manual `mappings`). None of it
 * expired: `BA-config-versioning-16` found the retention matrix missing entirely, so an
 * installation that ran for years kept every snapshot of every version forever.
 *
 * The policy is the one the other content categories follow - **the skeleton stays and
 * the content goes**:
 *
 * - kept: the row itself (version number, status, `createdAt`/`activatedAt`, the
 *   fingerprint columns), plus the shell of the snapshot — `schemaVersion`, `capturedAt`
 *   (when the state was captured), `scopes` (which domains it described) and
 *   `rollbackOfVersion` (where it came from);
 * - removed: every settings value, every routing rule, every SLA calendar/profile/rule/
 *   escalation, the priority matrix, the service catalog, the form schemas, the
 *   reference ids, and the templates/playbooks with their bodies and step instructions.
 *
 * The redacted snapshot is still a *parseable* `ConfigSnapshot` (empty collections), so
 * list, detail and the legacy rows keep working — but it describes no configuration, so
 * the decision paths refuse it (`assertConfigSnapshotRetained`): diffing it would report
 * a mass deletion that never happened, exporting it would ship an empty estate, and
 * activating it would wipe the live configuration. The refusal is explicit
 * (`CONFIG_SNAPSHOT_REDACTED`, 409) rather than a silent "nothing to do".
 *
 * A redaction is written together with a recomputed `snapshotHash`/`snapshotBytes`, so
 * the W3.67 integrity verdict stays `ok` — the row is still exactly what this application
 * wrote. `snapshotRedactedAt` is what distinguishes it, and it is the marker both the
 * executor's idempotency and the read path depend on.
 */

/** Same marker the other content executors write, so one grep finds every redaction. */
export const configSnapshotRedactionMarker = retentionRedactionMarker;

type RedactionCarrier = {
  readonly version: number;
  readonly snapshotRedactedAt?: Date | null;
};

export function isConfigSnapshotRedacted(record: RedactionCarrier): boolean {
  return record.snapshotRedactedAt instanceof Date;
}

/**
 * The guard the decision paths call before they read a snapshot for anything other than
 * display. `diff`, package export, shadow and activation/rollback all go through it.
 */
export function assertConfigSnapshotRetained(record: RedactionCarrier): void {
  if (!isConfigSnapshotRedacted(record)) return;
  throw new ConfigVersioningError(
    configVersioningErrorCodes.snapshotRedacted,
    undefined,
    {
      version: record.version,
      redactedAt: (record.snapshotRedactedAt as Date).toISOString(),
    },
  );
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Builds the retained shell from a stored snapshot without trusting its shape: the
 * column is JSON written by older releases, and a redaction job must not fail on a row
 * that a previous import already mangled - it has to shrink it.
 *
 * `capturedAt` falls back to the row's creation instant when the stored snapshot has no
 * usable value, because the field is part of the shell and must stay a valid timestamp.
 */
export function redactConfigSnapshot(
  stored: unknown,
  fallbackCapturedAt: Date,
): ConfigSnapshot {
  const source =
    stored !== null && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  const capturedAt =
    typeof source.capturedAt === 'string'
      ? source.capturedAt
      : fallbackCapturedAt.toISOString();
  const rollbackOfVersion =
    typeof source.rollbackOfVersion === 'number' ? source.rollbackOfVersion : null;
  return {
    schemaVersion: 1,
    capturedAt,
    scopes: readStringList(source.scopes),
    rollbackOfVersion,
    // Everything below is configuration content: emptied, not deleted, so the row still
    // parses as a snapshot with nothing in it.
    settings: {},
    routing: {
      rules: [],
      configuration: {
        unroutedQueueEnabled: false,
        unroutedQueueOwnerRole: configSnapshotRedactionMarker,
        requireCoverage: false,
      },
    },
    sla: {
      calendars: [],
      profiles: [],
      rules: [],
      escalations: [],
      priorityMatrix: [],
    },
    catalog: { services: [] },
    forms: { versions: [] },
    references: { organizationalUnits: [], groups: [] },
    templates: { responseTemplates: [], playbooks: [] },
  };
}

/**
 * `importMeta` of a package import: the provenance stays, the personal and free-text
 * parts go. Kept - source environment and version, when the package was exported, the
 * application version that produced it, the package id and the created/skipped counters -
 * because that is what an operator reads years later to answer "where did this
 * configuration come from". Dropped - `stepUp` (who confirmed the export and why),
 * `mappings` (manual natural-key to id mappings, which carry names) and `checksum`
 * (a fingerprint of content that no longer exists here).
 */
export function redactConfigImportMeta(
  value: unknown,
): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const meta = value as Record<string, unknown>;
  const retained: Record<string, unknown> = {};
  for (const key of [
    'sourceEnvironment',
    'sourceVersion',
    'exportedAt',
    'appVersion',
    'packageId',
    'created',
    'skipped',
    'signature',
    'signatureKeyId',
  ]) {
    if (meta[key] !== undefined && meta[key] !== null) retained[key] = meta[key];
  }
  retained.redacted = configSnapshotRedactionMarker;
  return retained;
}

/**
 * Shadow evidence is counters and a timestamp, but `actorUserId` names the person who
 * ran it. The counters stay (they are the evidence) and the identity goes; the read path
 * already falls back to `shadowedByUserId`, which the same pass clears.
 */
export function redactConfigShadowResult(
  value: unknown,
): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const rest = { ...(value as Record<string, unknown>) };
  delete rest.actorUserId;
  return rest;
}
