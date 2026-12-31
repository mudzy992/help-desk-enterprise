import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { RecentRequestLogStore } from './recent-request-log.store';

const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

describeIfDatabase(
  'recent request log PostgreSQL persistence (W1.20, BA-xcut-28)',
  () => {
    jest.setTimeout(30_000);

    let prisma: PrismaClient;
    let firstReplica: RecentRequestLogStore;
    let secondReplica: RecentRequestLogStore;
    const writtenIds: string[] = [];

    beforeAll(async () => {
      prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: databaseUrl! }),
      });
      await prisma.$connect();
      firstReplica = new RecentRequestLogStore(prisma as never);
      secondReplica = new RecentRequestLogStore(prisma as never);
    });

    afterAll(async () => {
      if (writtenIds.length > 0) {
        await prisma.recentRequestLog.deleteMany({
          where: { requestId: { in: writtenIds } },
        });
      }
      await prisma.$disconnect();
    });

    it('makes a flushed log from one API replica visible to another replica', async () => {
      const requestId = `w120-${randomUUID()}`;
      writtenIds.push(requestId);
      const message = `support bundle persistence ${randomUUID()}`;
      const since = new Date(Date.now() - 60_000);

      firstReplica.append({
        timestamp: new Date().toISOString(),
        level: 'warn',
        context: 'W1.20 integration',
        message,
        requestId,
      });
      await firstReplica.flush();

      await expect(secondReplica.listSince(since)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'warn',
            context: 'W1.20 integration',
            message,
            requestId,
          }),
        ]),
      );
    });

    it('enforces configured retention in PostgreSQL without a support-bundle request', async () => {
      const expiredRequestId = `w923-expired-${randomUUID()}`;
      const retainedRequestId = `w923-retained-${randomUUID()}`;
      writtenIds.push(expiredRequestId, retainedRequestId);
      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1_000;
      await prisma.recentRequestLog.createMany({
        data: [
          {
            id: randomUUID(),
            level: 'warn',
            context: 'W9.23 integration',
            message: 'expired retention fixture',
            requestId: expiredRequestId,
            createdAt: new Date(now - 31 * dayMs),
          },
          {
            id: randomUUID(),
            level: 'warn',
            context: 'W9.23 integration',
            message: 'retained retention fixture',
            requestId: retainedRequestId,
            createdAt: new Date(now - 29 * dayMs),
          },
        ],
      });

      await firstReplica.applyRetentionDays(30);

      const remaining = await prisma.recentRequestLog.findMany({
        where: { requestId: { in: [expiredRequestId, retainedRequestId] } },
        select: { requestId: true },
      });
      expect(remaining.map((row) => row.requestId)).toEqual([
        retainedRequestId,
      ]);
    });
  },
);
