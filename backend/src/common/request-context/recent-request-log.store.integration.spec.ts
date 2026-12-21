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
  },
);
