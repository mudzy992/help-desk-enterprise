import { Prisma } from '../../generated/prisma/client';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { ConfigVersionStatus } from '../../generated/prisma/enums';
import type { ConfigSnapshot } from './config-versioning.types';
import type { ConfigVersionRecord } from './to-config-version-response';

@Injectable()
export class ConfigVersioningRepository {
  constructor(private readonly prisma: PrismaService) {}

  list(): Promise<ConfigVersionRecord[]> {
    return this.prisma.configVersion.findMany({
      orderBy: { version: 'desc' },
    });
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
