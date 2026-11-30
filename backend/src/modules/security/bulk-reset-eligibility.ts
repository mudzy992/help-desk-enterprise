import type { Prisma } from '../../generated/prisma/client';
import { authorizationRoleKeys } from '../authorization/authorization.constants';

/**
 * W2.50 (`BA-security-06`) — one eligibility predicate, used by the read **and** the write.
 *
 * **Zašto.** `listEligibleUsers` je učitao kandidate i filtrirao SuperAdmine **u memoriji**, a
 * `updateMany` u transakciji je filtrirao samo `id` i `mustChangePassword`. Račun koji je između
 * liste i transakcije dobio `SUPER_ADMIN`, ušao u direktorij, deaktiviran ili anonimiziran i dalje
 * je bio označen i njegove sesije opozvane — suprotno dokumentovanoj politici da je SuperAdmin
 * zaštićen od bulk reset-a.
 *
 * **Sada.** Isti uslov postoji kao Prisma `where` fragment: `listEligibleUsers` ga koristi za
 * `findMany` (nema više filtriranja u memoriji), a blok unutar transakcije ga ponavlja prije ijednog
 * upisa. Red se prije toga zaključava (`FOR UPDATE`), pa grant role — koji pri FK provjeri traži
 * `FOR KEY SHARE` na istom redu — ne može proći između provjere i upisa: ili ga vidimo (i preskočimo
 * račun) ili se primjenjuje poslije naše transakcije.
 */
export const bulkResetEligibleUserWhere: Prisma.UserWhereInput = {
  isActive: true,
  isLocalOnly: true,
  localPasswordHash: { not: null },
  entraObjectId: null,
  directoryObjectGuid: null,
  anonymizedAt: null,
  userRoles: { none: { role: { key: authorizationRoleKeys.superAdmin } } },
};

/**
 * The same predicate without the role subquery, for the `updateMany` statements. The role part is
 * covered by the row lock plus the read above; keeping the write predicate scalar means the SQL is
 * a plain `UPDATE … WHERE`, which PostgreSQL can run without a subquery on the target table.
 */
export const bulkResetEligibleScalarWhere: Prisma.UserWhereInput = {
  isActive: true,
  isLocalOnly: true,
  localPasswordHash: { not: null },
  entraObjectId: null,
  directoryObjectGuid: null,
  anonymizedAt: null,
};

/**
 * Locks the candidate row for the rest of the transaction. `false` means the row is gone, so the
 * caller must not write anything for it.
 */
export async function lockUserForBulkReset(
  transaction: Prisma.TransactionClient,
  userId: string,
): Promise<boolean> {
  const rows = await transaction.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
  return rows.length > 0;
}
