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
  organizationalUnitPrincipalInvalidationNamespace,
  readOrganizationalUnitPrincipalInvalidationKey,
} from './organizational-unit-principal-invalidation';

const drainIntervalMs = 3_000;
const maxDispatchPerTick = 25;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * W2.60 (`BA-organizational-units-05`): delivers the unit-write invalidations the
 * create/update/delete/mapping paths committed to the outbox.
 *
 * This dispatcher is the mandatory half of the security side effect. The request
 * path may still notify immediately when the (optional) invalidator is wired, but
 * nothing depends on that call: a Redis outage, a restart between commit and
 * publish, or the `try/catch` in the service can only **delay** the tombstone and
 * the socket notice, never lose them. A failed delivery throws, so the outbox
 * keeps retrying with backoff and finally dead-letters the message for an
 * operator — which is the visible signal this finding asked for.
 *
 * The version is read from the database at delivery time, not trusted from the
 * payload: a retry after a later change publishes the version the database
 * actually holds, and a message for a deleted user is simply dropped.
 */
@Injectable()
export class OrganizationalUnitPrincipalInvalidationDispatcher
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(
    OrganizationalUnitPrincipalInvalidationDispatcher.name,
  );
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
          `ou_principal_invalidation_drain_failed reason=${errorText(error)}`,
        );
      });
    }, drainIntervalMs);
    this.timer.unref?.();
    void this.drain().catch((error: unknown) => {
      this.logger.warn(
        `ou_principal_invalidation_drain_failed reason=${errorText(error)}`,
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

  /** One message per user; exported for the tests and the integration spec. */
  async dispatchOne(): Promise<'idle' | 'succeeded' | 'retry' | 'dead-letter'> {
    return this.cacheInvalidation.dispatchOne(
      organizationalUnitPrincipalInvalidationNamespace,
      async (event) => {
        const userId = readOrganizationalUnitPrincipalInvalidationKey(event.key);
        if (userId === null) {
          /*
            A key we do not understand is not retryable: no number of attempts
            will turn it into a user id, so it dead-letters here instead of
            looping until the message expires.
          */
          throw new Error('OU_PRINCIPAL_INVALIDATION_KEY_INVALID');
        }
        const user = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { authzVersion: true },
        });
        if (user === null) {
          this.logger.log(
            `ou_principal_invalidation_skipped user=${userId} reason=user_missing revision=${event.revision}`,
          );
          return;
        }
        await this.invalidator.publishCommittedUserInvalidation(
          userId,
          user.authzVersion,
        );
        this.logger.log(
          `ou_principal_invalidation_published user=${userId} revision=${event.revision} authzVersion=${user.authzVersion}`,
        );
      },
    );
  }
}
