import type { Prisma } from '../../generated/prisma/client';
import type { OrganizationalUnitType } from '../../generated/prisma/enums';
import { createManualDirectoryOrganizationalUnitExternalId } from './create-manual-directory-organizational-unit-external-id';
import { ManualDirectoryCatalogError } from './manual-directory-catalog.error';

/**
 * Adopts a real tree unit into the catalogue (recursively, so `parentExternalId`
 * points at a real row). Without this a unit created by the install wizard could
 * never receive children: the catalogue only knew its own `example.com` rows.
 */
export async function ensureCatalogEntryForTreeUnit(
  transaction: Prisma.TransactionClient,
  unit: {
    readonly id: string;
    readonly name: string;
    readonly type: OrganizationalUnitType;
    readonly distinguishedName: string;
    readonly ouPath: string;
    readonly parentId: string | null;
  },
): Promise<string> {
  const existing = await transaction.manualDirectoryOrganizationalUnit.findUnique({
    where: { distinguishedName: unit.distinguishedName },
    select: { externalId: true },
  });
  if (existing !== null) {
    return existing.externalId;
  }
  const pathTaken = await transaction.manualDirectoryOrganizationalUnit.findUnique({
    where: { organizationalUnitPath: unit.ouPath },
    select: { distinguishedName: true },
  });
  if (pathTaken !== null) {
    throw new ManualDirectoryCatalogError('DUPLICATE_PATH', [], {
      organizationalUnitPath: unit.ouPath,
      catalogDistinguishedName: pathTaken.distinguishedName,
      distinguishedName: unit.distinguishedName,
    });
  }
  const parentExternalId =
    unit.parentId === null
      ? null
      : await adoptedParentExternalId(transaction, unit.parentId);
  const adopted = await transaction.manualDirectoryOrganizationalUnit.create({
    data: {
      externalId: createManualDirectoryOrganizationalUnitExternalId(unit.ouPath),
      displayName: unit.name,
      distinguishedName: unit.distinguishedName,
      organizationalUnitPath: unit.ouPath,
      parentExternalId,
      type: unit.type,
    },
  });
  return adopted.externalId;
}

async function adoptedParentExternalId(
  transaction: Prisma.TransactionClient,
  parentId: string,
): Promise<string | null> {
  const parent = await transaction.organizationalUnit.findUnique({
    where: { id: parentId },
    select: {
      id: true,
      name: true,
      type: true,
      distinguishedName: true,
      ouPath: true,
      parentId: true,
    },
  });
  if (parent === null) {
    return null;
  }
  return ensureCatalogEntryForTreeUnit(transaction, parent);
}

/**
 * W2.37c: the same adoption, addressed by tree id. An edit only knows the parent
 * id and needs the parent's catalogue `externalId`; loading the row here keeps
 * the recursion in one place.
 */
export async function ensureCatalogEntryForOrganizationalUnitId(
  transaction: Prisma.TransactionClient,
  organizationalUnitId: string,
): Promise<string | null> {
  const unit = await transaction.organizationalUnit.findUnique({
    where: { id: organizationalUnitId },
    select: {
      id: true,
      name: true,
      type: true,
      distinguishedName: true,
      ouPath: true,
      parentId: true,
    },
  });
  if (unit === null) {
    return null;
  }
  return ensureCatalogEntryForTreeUnit(transaction, unit);
}
