import { PrismaService } from '../../common/prisma/prisma.service';
import { groupMemberPreviewTake } from './groups.constants';
import { GroupsError } from './groups.error';

const memberOrderBy = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

const groupSelect = {
  id: true,
  name: true,
  key: true,
  organizationalUnitId: true,
  isFallback: true,
  isProblemGroup: true,
  isCabGroup: true,
  createdAt: true,
  updatedAt: true,
  organizationalUnit: { select: { ouPath: true } },
  /*
    W2.61 (`BA-groups-09`): the detail keeps a bounded preview. `_count` below is
    still the true total, and `GET /groups/:id/members` pages through the rest —
    a group with thousands of members must not build one enormous response.
  */
  members: {
    select: {
      id: true,
      userId: true,
      createdAt: true,
      user: { select: { displayName: true, email: true } },
    },
    orderBy: memberOrderBy,
    take: groupMemberPreviewTake,
  },
  _count: { select: { members: true } },
} as const;

export type LoadedGroupRecord = {
  readonly id: string;
  readonly name: string;
  readonly key: string;
  readonly organizationalUnitId: string;
  readonly isFallback: boolean;
  readonly isProblemGroup: boolean;
  readonly isCabGroup: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly organizationalUnit: { readonly ouPath: string };
  readonly members: readonly {
    readonly id: string;
    readonly userId: string;
    readonly createdAt: Date;
    readonly user: { readonly displayName: string; readonly email: string };
  }[];
  readonly _count: { readonly members: number };
};

export async function loadGroupRecord(
  prisma: PrismaService,
  groupId: string,
): Promise<LoadedGroupRecord> {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    select: groupSelect,
  });
  if (group === null) {
    throw new GroupsError('NOT_FOUND');
  }
  return group;
}
