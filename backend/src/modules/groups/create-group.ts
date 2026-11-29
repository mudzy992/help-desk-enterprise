import type { PrismaService } from '../../common/prisma/prisma.service';
import { auditLogActions } from '../audit-log/audit-log.constants';
import type { AuditLogWriteClient } from '../audit-log/audit-log.types';
import { assertOrganizationalUnitExists } from './assert-organizational-unit-exists';
import { clearFallbackForOrganizationalUnit } from './clear-fallback-for-organizational-unit';
import { generateGroupKey } from './generate-group-key';
import type { CreateGroupInput, GroupAuditContext, GroupResponse } from './groups.types';
import { loadGroupRecord } from './load-group-record';
import { normalizeGroupName } from './normalize-group-name';
import { isGroupKeyConflict } from './prisma-group-error';
import { recordGroupChange } from './record-group-change';
import { toGroupResponse } from './to-group-response';
import { withGroupFallbackLock } from './with-group-fallback-lock';

/**
 * W2.41 (`BA-groups-06`): `generateGroupKey` je read-before-write — dva ista
 * imena u istom trenutku izračunaju isti slug, a baza primi samo jedan. Umjesto
 * da drugi zahtjev padne (500 ili 409), cijeli pokušaj se ponavlja sa
 * **preračunatim** key-em; drugi prolaz vidi commit-ovan red i uzima `-2`.
 *
 * Tri pokušaja su dovoljna: svaki sljedeći vidi prethodni commit, pa je za
 * trajni konflikt potrebno da tri različita klijenta unose isto ime u istoj
 * milisekundi. Ako i tada padne, `mapGroupsError` vraća stabilan
 * **409 `DUPLICATE_KEY`** — nikad 500.
 */
export const maximumGroupKeyAttempts = 3;

export async function createGroup(
  prisma: PrismaService,
  input: CreateGroupInput,
  context: GroupAuditContext = { actorUserId: null, requestId: null },
): Promise<GroupResponse> {
  const name = normalizeGroupName(input.name);
  await assertOrganizationalUnitExists(prisma, input.organizationalUnitId);
  const isFallback = input.isFallback ?? false;

  let key = await generateGroupKey(prisma, name);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await createGroupWithKey(prisma, {
        name,
        key,
        isFallback,
        input,
        context,
      });
    } catch (error) {
      /*
        Samo izgubljena trka oko `Group_key_key` se ponavlja. Svaka druga greška
        (uključujući konflikt fallback indeksa) ide dalje nepromijenjena, jer
        ponavljanje ne bi promijenilo ništa osim broja audit pokušaja.
      */
      if (!isGroupKeyConflict(error) || attempt >= maximumGroupKeyAttempts) {
        throw error;
      }
      key = await generateGroupKey(prisma, name);
    }
  }
}

async function createGroupWithKey(
  prisma: PrismaService,
  args: {
    readonly name: string;
    readonly key: string;
    readonly isFallback: boolean;
    readonly input: CreateGroupInput;
    readonly context: GroupAuditContext;
  },
): Promise<GroupResponse> {
  const { name, key, isFallback, input, context } = args;
  const createdId = await prisma.$transaction(async (transaction) => {
    const client = transaction as unknown as PrismaService;
    const createInsideTransaction = async (): Promise<string> => {
      if (isFallback) {
        const previous = await client.group.findMany({
          where: { organizationalUnitId: input.organizationalUnitId, isFallback: true },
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
        await clearFallbackForOrganizationalUnit(client, input.organizationalUnitId);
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
              replacementGroupKey: key,
            },
          });
        }
      }
      const group = await client.group.create({
        data: {
          name,
          key,
          organizationalUnitId: input.organizationalUnitId,
          isFallback,
          isProblemGroup: input.isProblemGroup ?? false,
          isCabGroup: input.isCabGroup ?? false,
        },
      });
      await recordGroupChange(transaction as unknown as AuditLogWriteClient, {
        action: auditLogActions.groupCreated,
        entityId: group.id,
        actorUserId: context.actorUserId,
        requestId: context.requestId,
        organizationalUnitId: group.organizationalUnitId,
        metadata: {
          after: {
            name: group.name,
            key: group.key,
            organizationalUnitId: group.organizationalUnitId,
            isFallback: group.isFallback,
            isProblemGroup: group.isProblemGroup,
            isCabGroup: group.isCabGroup,
          },
        },
      });
      return group.id;
    };
    // W2.13 (`BA-groups-03`): creating a fallback group is a replace, so it takes
    // the per-unit lock. A create without the flag touches no invariant and stays
    // lock-free.
    return isFallback
      ? withGroupFallbackLock(client, input.organizationalUnitId, createInsideTransaction)
      : createInsideTransaction();
  });
  return toGroupResponse(await loadGroupRecord(prisma, createdId));
}
