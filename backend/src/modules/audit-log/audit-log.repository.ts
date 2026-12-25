import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { AuditLogRecord } from './audit-log.types';
import type { AuditChainStart } from './verify-audit-log-chain';

type AuditLogSnapshotReadClient = Pick<Prisma.TransactionClient, 'auditLog'>;

@Injectable()
export class AuditLogRepository {
  constructor(private readonly prisma: PrismaService) {}

  listOrganizationalUnits(): Promise<
    readonly { id: string; ouPath: string }[]
  > {
    return this.prisma.organizationalUnit.findMany({
      select: { id: true, ouPath: true },
      orderBy: { ouPath: 'asc' },
    });
  }

  async listForExportPage(input: {
    readonly organizationalUnitIds: readonly string[];
    readonly includeGlobalRecords: boolean;
    readonly take: number;
    readonly after: { readonly createdAt: Date; readonly id: string } | null;
  }): Promise<readonly AuditLogRecord[]> {
    const scope: Prisma.AuditLogWhereInput[] = [
      { organizationalUnitId: { in: [...input.organizationalUnitIds] } },
      ...(input.includeGlobalRecords ? [{ organizationalUnitId: null }] : []),
    ];
    const after: Prisma.AuditLogWhereInput[] = input.after === null ? [] : [{ OR: [
      { createdAt: { gt: input.after.createdAt } },
      { createdAt: input.after.createdAt, id: { gt: input.after.id } },
    ] }];
    const records = await this.prisma.auditLog.findMany({
      where: {
        AND: [
          { OR: scope },
          ...after,
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: input.take,
    });
    return records.map(toAuditLogRecord);
  }

  /**
   * Paket 5.4.0-f follow-up: display names of the actors on one page. One query
   * for the whole page — the list used to show a raw user id, which tells an
   * operator nothing. Ids without a user (deleted account, or the
   * pseudonymous actor of a failed sign-in) simply have no entry.
   */
  async listActorDisplayNames(
    ids: readonly string[],
  ): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, displayName: true },
    });
    return new Map(users.map((user) => [user.id, user.displayName]));
  }

  /**
   * W3.15 (`BA-privacy-04`): the newest chain epoch, so every anchor can name the
   * rewrite it was published after. `null` while no redaction ever happened.
   */
  async findLatestChainEpoch(): Promise<{ sequence: number; postHeadsDigest: string } | null> {
    return this.prisma.auditChainEpoch.findFirst({
      orderBy: { sequence: 'desc' },
      select: { sequence: true, postHeadsDigest: true },
    });
  }

  /** Records that the anchor sink accepted an anchor carrying this epoch. */
  async markChainEpochAnchored(sequence: number, anchoredAt: Date): Promise<void> {
    await this.prisma.auditChainEpoch.updateMany({
      where: { sequence, anchoredAt: null },
      data: { anchoredAt },
    });
  }

  async findChainHeads(): Promise<readonly AuditLogRecord[]> {
    const records = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT DISTINCT ON ("chainPartition") *
      FROM "AuditLog"
      ORDER BY "chainPartition" ASC, "createdAt" DESC, "id" DESC`;
    return records.map((record) => toAuditLogRecord(record as never));
  }

  async listRecentChainSnapshot(take: number): Promise<readonly AuditLogRecord[]> {
    const records = await this.prisma.auditLog.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
    return records.map(toAuditLogRecord).reverse();
  }

  async findRecentSnapshotStart(
    take: number,
    client: AuditLogSnapshotReadClient = this.prisma,
  ): Promise<{ readonly createdAt: Date; readonly id: string } | null> {
    const [row] = await client.auditLog.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: take - 1,
      take: 1,
      select: { createdAt: true, id: true },
    });
    return row ?? null;
  }

  async listRecentSnapshotPage(input: {
    readonly start: { readonly createdAt: Date; readonly id: string } | null;
    readonly after: { readonly createdAt: Date; readonly id: string } | null;
    readonly take: number;
    readonly client?: AuditLogSnapshotReadClient;
  }): Promise<readonly AuditLogRecord[]> {
    const client = input.client ?? this.prisma;
    const filters: Prisma.AuditLogWhereInput[] = [];
    if (input.start !== null) {
      filters.push({
        OR: [
          { createdAt: { gt: input.start.createdAt } },
          {
            createdAt: input.start.createdAt,
            id: { gte: input.start.id },
          },
        ],
      });
    }
    if (input.after !== null) {
      filters.push({
        OR: [
          { createdAt: { gt: input.after.createdAt } },
          { createdAt: input.after.createdAt, id: { gt: input.after.id } },
        ],
      });
    }
    const records = await client.auditLog.findMany({
      ...(filters.length === 0 ? {} : { where: { AND: filters } }),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: input.take,
    });
    return records.map(toAuditLogRecord);
  }

  async listChainPage(input: {
    readonly take: number;
    readonly after: { readonly createdAt: Date; readonly id: string } | null;
  }): Promise<readonly AuditLogRecord[]> {
    const where: Prisma.AuditLogWhereInput | undefined = input.after === null ? undefined : { OR: [
      { createdAt: { gt: input.after.createdAt } },
      { createdAt: input.after.createdAt, id: { gt: input.after.id } },
    ] };
    const records = await this.prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: input.take,
    });
    return records.map(toAuditLogRecord);
  }

  /** Paket 2.6 (§6.5): the latest retention checkpoint, if audit rows were purged. */
  async findLatestCheckpoint(): Promise<AuditChainStart | null> {
    const checkpoint = await this.prisma.auditChainCheckpoint.findFirst({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { throughHash: true, throughCreatedAt: true, purgedCount: true, partitionHeads: true },
    });
    if (checkpoint === null) return null;
    return {
      throughHash: checkpoint.throughHash,
      throughCreatedAt: checkpoint.throughCreatedAt,
      purgedCount: checkpoint.purgedCount,
      partitionHeads:
        checkpoint.partitionHeads !== null && typeof checkpoint.partitionHeads === 'object' && !Array.isArray(checkpoint.partitionHeads)
          ? checkpoint.partitionHeads as Record<string, string>
          : {},
    };
  }

  async listPage(input: {
    readonly organizationalUnitIds: readonly string[];
    readonly includeGlobalRecords: boolean;
    readonly take: number;
    readonly cursor: string | null;
  }): Promise<{
    readonly items: readonly AuditLogRecord[];
    readonly nextCursor: string | null;
  }> {
    const records = await this.prisma.auditLog.findMany({
      where: {
        OR: [
          { organizationalUnitId: { in: [...input.organizationalUnitIds] } },
          ...(input.includeGlobalRecords ? [{ organizationalUnitId: null }] : []),
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.take + 1,
      ...(input.cursor === null
        ? {}
        : { cursor: { id: input.cursor }, skip: 1 }),
    });
    const hasMore = records.length > input.take;
    const items = records.slice(0, input.take).map(toAuditLogRecord);
    return {
      items,
      nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * Paket 5.4.0-d (M6): the security journal page. Deliberately a separate
   * query from `listPage`: it is **not** OU-scoped (the caller is a
   * SuperAdmin) and it pins the mandatory `auth.` prefix in the WHERE clause,
   * so no filter value can widen it to another event class. `userId` matches
   * the target (`entityId`) or the actor (`actorUserId`) of the entry.
   */
  async listAuthPage(input: {
    readonly action: string | null;
    readonly userId: string | null;
    readonly take: number;
    readonly cursor: string | null;
  }): Promise<{
    readonly items: readonly AuditLogRecord[];
    readonly nextCursor: string | null;
  }> {
    const records = await this.prisma.auditLog.findMany({
      where: {
        action: input.action ?? { startsWith: 'auth.' },
        ...(input.userId === null
          ? {}
          : { OR: [{ entityId: input.userId }, { actorUserId: input.userId }] }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.take + 1,
      ...(input.cursor === null
        ? {}
        : { cursor: { id: input.cursor }, skip: 1 }),
    });
    const hasMore = records.length > input.take;
    const items = records.slice(0, input.take).map(toAuditLogRecord);
    return {
      items,
      nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null,
    };
  }
}

function toAuditLogRecord(record: {
  readonly id: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly metadata: unknown;
  readonly requestId: string | null;
  readonly previousHash: string | null;
  readonly hash: string;
  readonly actorUserId: string | null;
  readonly organizationalUnitId: string | null;
  readonly createdAt: Date;
  readonly hashVersion?: number;
  readonly metadataDigest?: string | null;
  readonly redactedAt?: Date | null;
  readonly hashAlgorithm?: string;
  readonly chainPartition?: string;
  readonly actionSchemaVersion?: number;
}): AuditLogRecord {
  return {
    id: record.id,
    action: record.action,
    entityType: record.entityType,
    entityId: record.entityId,
    metadata: asJsonValue(record.metadata),
    requestId: record.requestId,
    previousHash: record.previousHash,
    hash: record.hash,
    actorUserId: record.actorUserId,
    organizationalUnitId: record.organizationalUnitId,
    createdAt: record.createdAt,
    hashVersion: record.hashVersion ?? 1,
    metadataDigest: record.metadataDigest ?? null,
    redactedAt: record.redactedAt ?? null,
    hashAlgorithm: record.hashAlgorithm as AuditLogRecord['hashAlgorithm'],
    chainPartition: record.chainPartition ?? 'global',
    actionSchemaVersion: record.actionSchemaVersion ?? 1,
  };
}

function asJsonValue(value: unknown): AuditLogRecord['metadata'] {
  if (value === null || value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value)) as AuditLogRecord['metadata'];
}
