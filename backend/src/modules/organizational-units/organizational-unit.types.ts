import type { OrganizationalUnitType } from '../../generated/prisma/enums';
export type { OrganizationalUnitAuditContext, OrganizationalUnitDeleteBlocker, OrganizationalUnitDeleteResponse, OrganizationalUnitDeleteWarning } from './organizational-unit-delete.types';

export type OrganizationalUnitRecord = {
  readonly id: string;
  readonly name: string;
  readonly type: OrganizationalUnitType;
  readonly distinguishedName: string;
  readonly ouPath: string;
  readonly company: string | null;
  readonly department: string | null;
  readonly parentId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type OrganizationalUnitResponse = {
  readonly id: string;
  readonly name: string;
  readonly type: OrganizationalUnitType;
  readonly distinguishedName: string;
  readonly ouPath: string;
  readonly company: string | null;
  readonly department: string | null;
  readonly parentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type OrganizationalUnitUserResponse = {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly organizationalUnitId: string | null;
};

/**
 * W2.63 (`BA-organizational-units-08`): `users` is a **preview** of at most
 * `organizationalUnitLimits.detailUserPreview` rows, and `userCount` is the true
 * number of mapped users. The same split `GET /groups/:id` uses for members, so
 * a detail response no longer grows with the size of the unit.
 */
export type OrganizationalUnitDetailResponse = OrganizationalUnitResponse & {
  readonly children: readonly OrganizationalUnitResponse[];
  readonly users: readonly OrganizationalUnitUserResponse[];
  readonly userCount: number;
};

/**
 * W2.63 (`BA-organizational-units-08`): one page of
 * `GET /organizational-units/:id/users`. `total` is the number of users mapped
 * into the unit (the cursor does not narrow it), `nextCursor` is `null` on the
 * last page.
 */
export type OrganizationalUnitUserPageResponse = {
  readonly items: readonly OrganizationalUnitUserResponse[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
};

export type OrganizationalUnitTreeNodeResponse = OrganizationalUnitResponse & {
  readonly children: readonly OrganizationalUnitTreeNodeResponse[];
};

/**
 * W2.36 (`BA-organizational-units-06`): the shape a caller **without**
 * `organizationalUnit.manage` receives from `GET /organizational-units/tree`.
 * It carries what a selector needs (identity, label, icon type and the parent
 * structure) and nothing that describes the directory topology: no
 * `distinguishedName`, no `ouPath`, no company/department, no timestamps.
 */
export type OrganizationalUnitTreeSummaryNode = {
  readonly id: string;
  readonly name: string;
  readonly type: OrganizationalUnitType;
  readonly children: readonly OrganizationalUnitTreeSummaryNode[];
};

/** The tree route answers with either shape; which one is decided server-side. */
export type OrganizationalUnitTreeResponseNode =
  | OrganizationalUnitTreeNodeResponse
  | OrganizationalUnitTreeSummaryNode;

export type CreateOrganizationalUnitInput = {
  readonly name: string;
  readonly type: OrganizationalUnitType;
  readonly distinguishedName: string;
  readonly parentId?: string | null;
  readonly company?: string | null;
  readonly department?: string | null;
};

export type UpdateOrganizationalUnitInput = {
  readonly name?: string;
  readonly type?: OrganizationalUnitType;
  readonly distinguishedName?: string;
  readonly parentId?: string | null;
  readonly company?: string | null;
  readonly department?: string | null;
};

export type AssignUserOrganizationalUnitInput = {
  readonly userId: string;
  readonly organizationalUnitId: string | null;
};
