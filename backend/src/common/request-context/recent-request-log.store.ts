import { randomUUID } from 'node:crypto';
import {
  Injectable,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { recentRequestLogMaxEntries } from './request-context.constants';
import type { RecentRequestLogEntry } from './recent-request-log.types';

type StoredRecentRequestLogEntry = {
  readonly id: string;
  readonly level: RecentRequestLogEntry['level'];
  readonly context: string | null;
  readonly message: string;
  readonly requestId: string | null;
  readonly createdAt: Date;
};

const writeBatchSize = 250;
const flushIntervalMs = 1_000;
const maintenanceIntervalMs = 60_000;

/**
 * Bounded write-behind persistence for the sanitized support-bundle log stream.
 * PostgreSQL is the shared source; the in-memory queue is only a short-lived
 * delivery buffer and remains bounded while the database is unavailable.
 */
@Injectable()
export class RecentRequestLogStore
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly pending: StoredRecentRequestLogEntry[] = [];
  private flushInProgress: Promise<boolean> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retentionDays = 14;
  private lastMaintenanceAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  get pendingCount(): number {
    return this.pending.length;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.flush();
    }, flushIntervalMs);
    this.timer.unref();
  }

  append(entry: RecentRequestLogEntry): void {
    this.pending.push({
      id: randomUUID(),
      level: entry.level,
      context: entry.context,
      message: entry.message,
      requestId: entry.requestId,
      createdAt: new Date(entry.timestamp),
    });
    if (this.pending.length > recentRequestLogMaxEntries) {
      this.pending.shift();
    }
    if (this.pending.length >= writeBatchSize) {
      void this.flush();
    }
  }

  setRetentionDays(retentionDays: number): void {
    if (!Number.isInteger(retentionDays) || retentionDays < 1) {
      throw new RangeError('request log retention must be a positive integer');
    }
    this.retentionDays = retentionDays;
  }

  async listSince(since: Date): Promise<readonly RecentRequestLogEntry[]> {
    await this.flush();
    await this.pruneExpiredAndExcess();
    const rows = await this.prisma.recentRequestLog.findMany({
      where: { createdAt: { gte: since } },
      // Prefer the newest rows before applying the safety cap. An ascending
      // query can fill the cap with old startup traffic and omit the request
      // that caused the support bundle to be generated.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: recentRequestLogMaxEntries,
    });
    return rows.reverse().map((row) => ({
      timestamp: row.createdAt.toISOString(),
      level: row.level as RecentRequestLogEntry['level'],
      context: row.context,
      message: row.message,
      requestId: row.requestId,
    }));
  }

  async flush(): Promise<void> {
    if (this.flushInProgress !== null) {
      const written = await this.flushInProgress;
      if (written && this.pending.length > 0) {
        await this.flush();
      }
      return;
    }
    if (this.pending.length === 0) {
      return;
    }

    const batch = this.pending.splice(0, writeBatchSize);
    const write = this.writeBatch(batch);
    this.flushInProgress = write;
    let written = false;
    try {
      written = await write;
    } finally {
      this.flushInProgress = null;
    }
    if (written && this.pending.length >= writeBatchSize) {
      await this.flush();
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.pending.length > 0) {
      const before = this.pending.length;
      await this.flush();
      // A database outage must not hold process shutdown forever.
      if (this.pending.length >= before) {
        return;
      }
    }
  }

  private async writeBatch(
    batch: readonly StoredRecentRequestLogEntry[],
  ): Promise<boolean> {
    try {
      await this.prisma.recentRequestLog.createMany({ data: [...batch] });
    } catch {
      // Logging must never recurse through the same logger or block application
      // requests. Retain the batch for a bounded retry on the next flush tick.
      this.pending.unshift(...batch);
      if (this.pending.length > recentRequestLogMaxEntries) {
        this.pending.splice(
          0,
          this.pending.length - recentRequestLogMaxEntries,
        );
      }
      return false;
    }

    const now = Date.now();
    if (now - this.lastMaintenanceAt >= maintenanceIntervalMs) {
      this.lastMaintenanceAt = now;
      await this.pruneExpiredAndExcess();
    }
    return true;
  }

  private async pruneExpiredAndExcess(): Promise<void> {
    const cutoff = new Date(
      Date.now() - this.retentionDays * 24 * 60 * 60 * 1_000,
    );
    try {
      await this.prisma.recentRequestLog.deleteMany({
        where: { createdAt: { lt: cutoff } },
      });
      await this.prisma.$executeRaw`
        DELETE FROM "RecentRequestLog"
        WHERE "id" IN (
          SELECT "id" FROM "RecentRequestLog"
          ORDER BY "createdAt" DESC, "id" DESC
          OFFSET ${recentRequestLogMaxEntries}
        )
      `;
    } catch {
      // Retention cleanup is retried on the next maintenance interval. Failed
      // pruning does not turn a successful log write into a logging failure.
    }
  }
}
