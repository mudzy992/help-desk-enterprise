import { Prisma } from '../../generated/prisma/client';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { ConfigVersionStatus } from '../../generated/prisma/enums';
import type { ConfigSnapshot } from './config-versioning.types';
import type { ConfigVersionRecord } from './to-config-version-response';

@Injectable()
export class ConfigVersioningRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * W3.67 (`BA-config-versioning-15`): a page, not the table.
   *
   * `POST /config-versions` can be called by any administrator and every import adds a
   * row, so an installation that has been running for a year answers `GET` with
   * hundreds of multi-hundred-kilobyte rows and parses each one. The page is ordered by
   * the version number (unique and immutable), and the cursor is simply "below this
   * number" - which stays correct while new versions are being created above it.
   *
   * `take: limit + 1` is deliberate: the extra row is how the caller learns that there
   * is another page without a second `count(*)` query.
   */
  listPage(input: {
    readonly limit: number;
    readonly beforeVersion: number | null;
    readonly status: ConfigVersionStatus | null;
  }): Promise<ConfigVersionRecord[]> {
    return this.prisma.configVersion.findMany({
      where: {
        ...(input.beforeVersion === null
          ? {}
          : { version: { lt: input.beforeVersion } }),
        ...(input.status === null ? {} : { status: input.status }),
      },
      orderBy: { version: 'desc' },
      take: input.limit + 1,
    });
  }

  /**
   * W3.67: the integrity sweep walks the whole table without loading it. Ordered by
   * `id` so the CLI can resume, and projecting only the columns the check needs.
   */
  listIntegrityBatch(input: {
    readonly afterId: string | null;
    readonly limit: number;
  }): Promise<
    Array<
      Pick<
        ConfigVersionRecord,
        'id' | 'version' | 'snapshot' | 'snapshotHash' | 'snapshotBytes'
      >
    >
  > {
    return this.prisma.configVersion.findMany({
      where: input.afterId === null ? {} : { id: { gt: input.afterId } },
      orderBy: { id: 'asc' },
      take: input.limit,
      select: {
        id: true,
        version: true,
        snapshot: true,
        snapshotHash: true,
        snapshotBytes: true,
      },
    });
  }

  /** W3.67: fills a hash the backfill computed; a row that already has one is untouched. */
  async setSnapshotIntegrity(
    id: string,
    integrity: { readonly hash: string; readonly bytes: number },
  ): Promise<boolean> {
    const { count } = await this.prisma.configVersion.updateMany({
      where: { id, snapshotHash: null },
      data: { snapshotHash: integrity.hash, snapshotBytes: integrity.bytes },
    });
    return count === 1;
  }

  findById(id: string): Promise<ConfigVersionRecord | null> {
    return this.prisma.configVersion.findUnique({ where: { id } });
  }

  findByVersion(version: number): Promise<ConfigVersionRecord | null> {
    return this.prisma.configVersion.findUnique({ where: { version } });
  }

  findActive(): Promise<ConfigVersionRecord | null> {
    return this.prisma.configVersion.findFirst({
      where: { status: 'ACTIVE' },
    });
  }

  create(input: {
    readonly version: number;
    readonly snapshot: ConfigSnapshot;
    readonly releaseNotes: string | null;
    readonly createdByUserId: string | null;
    readonly status?: ConfigVersionStatus;
  }): Promise<ConfigVersionRecord> {
    return this.prisma.configVersion.create({
      data: {
        version: input.version,
        status: input.status ?? 'DRAFT',
        snapshot: input.snapshot as Prisma.InputJsonValue,
        releaseNotes: input.releaseNotes,
        createdByUserId: input.createdByUserId,
      },
    });
  }

  /**
   * W3.32 (`BA-config-versioning-09`): a status change is a compare-and-set.
   *
   * `update({ where: { id } })` writes whatever the caller decided on, whenever they
   * decided it. The caller then returns a row it believes it produced - which is how
   * `validate` could answer "VALIDATED" for a version somebody else had already moved
   * on. Returns `false` when the expected status was not there any more; deciding
   * what that means stays with the caller (`validate` reads the row again and is
   * idempotent when the other writer did the same thing).
   */
  async transitionStatus(
    id: string,
    from: readonly ConfigVersionStatus[],
    to: ConfigVersionStatus,
  ): Promise<boolean> {
    const { count } = await this.prisma.configVersion.updateMany({
      where: { id, status: { in: [...from] } },
      data: { status: to },
    });
    return count === 1;
  }
}
