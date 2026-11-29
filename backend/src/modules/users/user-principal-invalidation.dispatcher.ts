import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  readUserPrincipalInvalidationKey,
  userPrincipalInvalidationNamespace,
} from './user-principal-invalidation';

const drainIntervalMs = 3_000;
const maxDispatchPerTick = 25;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * W2.44 (`BA-users-06`): delivers the principal invalidations the user writes
 * committed to the outbox.
 *
 * This is the mandatory half of the security side effect; the request-path call is
 * only the fast path. A failed delivery throws, so the outbox retries with
 * backoff and finally dead-letters the message — the visible signal the finding
 * asked for, instead of a swallowed `logger.warn` nobody reads.
 *
 * Two details differ from the group dispatcher on purpose:
 *
 * - the version is read from the database at delivery time, so a retry publishes
 *   what the row actually says now;
 * - a **missing** user is not skipped. Deletion commits the bump first and then
 *   removes the row, so by delivery time the account is gone; publishing `null`
 *   drops the cache pointer, which is exactly what a deleted account needs.
 */
@Injectable()
export class UserPrincipalInvalidationDispatcher
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(UserPrincipalInvalidationDispatcher.name);
  private timer?: ReturnType<typeof setInterval>;
  private draining = false;

  constructor(
    private readonly cacheInvalidation: CacheInvalidationService,
    private readonly invalidator: PrincipalContextInvalidator,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.drain().catch((error: unknown) => {
        this.logger.warn(
          `user_principal_invalidation_drain_failed reason=${errorText(error)}`,
        );
      });
    }, drainIntervalMs);
    this.timer.unref?.();
    void this.drain().catch((error: unknown) => {
      this.logger.warn(
        `user_principal_invalidation_drain_failed reason=${errorText(error)}`,
      );
    });
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let index = 0; index < maxDispatchPerTick; index += 1) {
        const result = await this.dispatchOne();
        if (result === 'idle') break;
      }
    } finally {
      this.draining = false;
    }
  }

  /** One message per account; exported for the tests and the integration spec. */
  async dispatchOne(): Promise<'idle' | 'succeeded' | 'retry' | 'dead-letter'> {
    return this.cacheInvalidation.dispatchOne(
      userPrincipalInvalidationNamespace,
      async (event) => {
        const userId = readUserPrincipalInvalidationKey(event.key);
        if (userId === null) {
          throw new Error('USER_PRINCIPAL_INVALIDATION_KEY_INVALID');
        }
        const user = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { authzVersion: true },
        });
        await this.invalidator.publishCommittedUserInvalidation(
          userId,
          user === null ? null : user.authzVersion,
        );
        this.logger.log(
          `user_principal_invalidation_published user=${userId} revision=${event.revision} authzVersion=${user === null ? 'none' : user.authzVersion}`,
        );
      },
    );
  }
}
