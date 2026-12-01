import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import { assertFallbackRemovalAllowed } from './assert-fallback-removal-allowed';
import { assertGroupFlagCanBeCleared } from './group-flag-lifecycle';
import { clearFallbackForOrganizationalUnit } from './clear-fallback-for-organizational-unit';
import type { GroupAuditContext, UpdateGroupInput, UpdateGroupOutcome } from './groups.types';
import { loadGroupRecord } from './load-group-record';
import { normalizeGroupName } from './normalize-group-name';
import { recordGroupChange } from './record-group-change';
import { toGroupResponse } from './to-group-response';
import { withGroupFallbackLock } from './with-group-fallback-lock';
import { withGroupFlagLock } from './with-group-flag-lock';

export async function updateGroup(
  prisma: PrismaService,
  groupId: string,
  input: UpdateGroupInput,
  context: GroupAuditContext = { actorUserId: null, requestId: null },
): Promise<UpdateGroupOutcome> {
  const current = await loadGroupRecord(prisma, groupId);
  const name = input.name === undefined ? current.name : normalizeGroupName(input.name);
  const isFallback = input.isFallback === undefined ? current.isFallback : input.isFallback;
  const isProblemGroup = input.isProblemGroup ?? current.isProblemGroup;
  const isCabGroup = input.isCabGroup ?? current.isCabGroup;
  const beforeGroup = {
    name: current.name,
    isFallback: current.isFallback,
    isProblemGroup: current.isProblemGroup,
    isCabGroup: current.isCabGroup,
  };
  const afterGroup = { name, isFallback, isProblemGroup, isCabGroup };
  const changedFields = (Object.keys(afterGroup) as (keyof typeof afterGroup)[]).filter(
    (field) => beforeGroup[field] !== afterGroup[field],
  );
  /*
    W2.62 (`BA-groups-10`): an identical PATCH used to run the whole transaction —
    `updatedAt` moved, an audit row was written with empty `before`/`after`, the
    admin screens were told the domain changed, and the detail was read again.
    Nothing is written here, so nothing of that happens; the record just loaded is
    the answer, and it is the same one the caller would have received.
  */
  if (changedFields.length === 0) {
    return { row: toGroupResponse(current), changed: false };
  }

  await prisma.$transaction(async (transaction) => {
    const client = transaction as unknown as PrismaService;
    const updateInsideTransaction = async (): Promise<void> => {
      if (isFallback && !current.isFallback) {
        const previous = await client.group.findMany({
          where: {
            organizationalUnitId: current.organizationalUnitId,
            isFallback: true,
            id: { not: groupId },
          },
          select: {
            id: true,
            name: true,
            key: true,
            organizationalUnitId: true,
            isFallback: true,
            isProblemGroup: true,
            isCabGroup: true,
          },
        });
        await clearFallbackForOrganizationalUnit(client, current.organizationalUnitId, groupId);
        for (const group of previous) {
          await recordGroupChange(transaction as unknown as AuditLogWriteClient, {
            action: auditLogActions.groupUpdated,
            entityId: group.id,
            actorUserId: context.actorUserId,
            requestId: context.requestId,
            organizationalUnitId: group.organizationalUnitId,
            metadata: {
              reason: 'fallback_reassigned',
              before: { isFallback: true },
              after: { isFallback: false },
              replacementGroupId: groupId,
            },
          });
        }
      }
      const updated = await client.group.update({
        where: { id: groupId },
        data: { name, isFallback, isProblemGroup, isCabGroup },
      });
      if (changedFields.length > 0) {
        await recordGroupChange(transaction as unknown as AuditLogWriteClient, {
          action: auditLogActions.groupUpdated,
          entityId: groupId,
          actorUserId: context.actorUserId,
          requestId: context.requestId,
          organizationalUnitId: updated.organizationalUnitId,
          metadata: {
            before: Object.fromEntries(changedFields.map((field) => [field, beforeGroup[field]])),
            after: Object.fromEntries(changedFields.map((field) => [field, afterGroup[field]])),
          },
        });
      }
    };

    const writeWithFallbackPolicy = async (): Promise<void> => {
      if (isFallback === current.isFallback) {
        await updateInsideTransaction();
        return;
      }
      // W2.13 (`BA-groups-03`): only a flag toggle touches the invariant, so only a
      // toggle pays for the lock. Turning the flag on is a replace (the previous
      // fallback is released in the same locked transaction); turning it off is
      // refused when it would leave the unit without a fallback.
      await withGroupFallbackLock(client, current.organizationalUnitId, async () => {
        if (!isFallback) {
          await assertFallbackRemovalAllowed(client, {
            groupId,
            organizationalUnitId: current.organizationalUnitId,
          });
        }
        await updateInsideTransaction();
      });
    };

    /*
      W2.40 (`BA-groups-05`): `isProblemGroup` / `isCabGroup` nisu opis nego
      prekidač modula, pa se gase samo pod preflight-om koji ima impact count.
      Provjera ide **unutar** transakcije i pod lock-om za ovu grupu, jer je
      gašenje read-count-write: bez lock-a dvije istovremene izmjene mogu obje
      pročitati „postoji još jedna grupa iste oznake“ i onda je obje ugasiti —
      nakon čega modul ostane bez ijedne eligible grupe.
    */
    const clearsProblemFlag = current.isProblemGroup && !isProblemGroup;
    const clearsCabFlag = current.isCabGroup && !isCabGroup;
    if (!clearsProblemFlag && !clearsCabFlag) {
      await writeWithFallbackPolicy();
      return;
    }
    await withGroupFlagLock(client, groupId, async () => {
      if (clearsProblemFlag) {
        await assertGroupFlagCanBeCleared(client, { groupId, flag: 'problem' });
      }
      if (clearsCabFlag) {
        await assertGroupFlagCanBeCleared(client, { groupId, flag: 'cab' });
      }
      await writeWithFallbackPolicy();
    });
  });
  return { row: toGroupResponse(await loadGroupRecord(prisma, groupId)), changed: true };
}
