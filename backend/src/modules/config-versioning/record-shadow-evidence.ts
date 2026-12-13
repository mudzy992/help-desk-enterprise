import type { Prisma } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigVersionStaleError } from './config-version-stale';
import { recordConfigVersionAudit } from './record-config-version-audit';
import type { ConfigShadowEvidence } from './config-versioning.types';

/** Statuses a shadow run may start from; anything else is a decision already taken. */
export const shadowableConfigVersionStatuses = ['DRAFT', 'VALIDATED', 'SHADOW'] as const;

/**
 * W3.64 (`BA-config-versioning-12`): write the shadow evidence **and** the status it
 * implies in one statement.
 *
 * `repository.transitionStatus` exists for CAS status moves (`W3.32`) but it carries
 * nothing else, and evidence written by a second statement could land on a version
 * that moved between the two. So the condition lives on the write: one `updateMany`
 * that says "if this version is still shadowable, then it is shadowed, by this actor,
 * at this time, with this result". `count !== 1` means the version left the state the
 * run was computed against, and the caller gets `CONFIG_STALE` — the same instruction
 * as everywhere else in this module: look again.
 *
 * A `VALIDATED` version becomes `SHADOW`; a `DRAFT` stays `DRAFT` (shadowing is not
 * validation, and promoting a draft would let a run skip the gate that `validate`
 * represents); a re-run stays `SHADOW`.
 */
export async function recordShadowEvidence(
  prisma: PrismaService,
  input: {
    readonly versionId: string;
    readonly version: number;
    readonly status: string;
    readonly evidence: ConfigShadowEvidence;
  },
): Promise<void> {
  const nextStatus = input.status === 'VALIDATED' ? 'SHADOW' : input.status;
  await prisma.$transaction(async (transaction) => {
    const { count } = await transaction.configVersion.updateMany({
      where: { id: input.versionId, status: { in: [...shadowableConfigVersionStatuses] } },
      data: {
        status: nextStatus as Prisma.ConfigVersionUpdateManyMutationInput['status'],
        shadowedAt: new Date(input.evidence.runAt),
        shadowedByUserId: input.evidence.actorUserId,
        shadowResult: input.evidence as unknown as Prisma.InputJsonValue,
      },
    });
    if (count !== 1) {
      throw createConfigVersionStaleError({
        version: input.version,
        expectedStatus: input.status,
      });
    }
    await recordConfigVersionAudit(transaction, {
      action: auditLogActions.configVersionShadowed,
      entityId: input.versionId,
      actorUserId: input.evidence.actorUserId,
      metadata: {
        version: input.version,
        sampleSize: input.evidence.sampleSize,
        routingGroupMismatches: input.evidence.routingGroupMismatches,
        slaRuleMismatches: input.evidence.slaRuleMismatches,
        mismatchRatio: input.evidence.mismatchRatio,
        maxMismatchRatio: input.evidence.maxMismatchRatio,
        accepted: input.evidence.accepted,
        policyVersion: input.evidence.policyVersion,
        // W3.91: how much of the configuration space the sample reached - counts
        // only, never a ticket field.
        coverageRatio: input.evidence.coverage.ratio,
        coveredStrata: input.evidence.coverage.coveredStrata,
        strata: input.evidence.coverage.strata,
      },
    });
  });
}

export function assertConfigVersionShadowable(status: string): void {
  if (!(shadowableConfigVersionStatuses as readonly string[]).includes(status)) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.shadowNotReady,
      undefined,
      { status },
    );
  }
}
