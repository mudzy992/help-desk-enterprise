import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { redisTokens } from '../../common/redis/redis.tokens';
import { readSettingsRevision, settingsRevisionNumber } from '../settings/settings-revision';
import { invalidateConfigurationCaches } from '../settings/invalidate-configuration-caches';
import {
  configurationInvalidationInstanceId,
  publishConfigurationInvalidation,
  startConfigurationInvalidationSubscriber,
} from './configuration-invalidation.bridge';
import { configurationInvalidationNamespace } from './configuration-invalidation';

const drainIntervalMs = 3_000;
const maxDispatchPerTick = 25;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * W3.69 (`BA-config-versioning-17`): delivers the configuration invalidations an apply
 * committed, and listens for the ones another instance delivered.
 *
 * Two halves of the same proof:
 *
 * 1. **Durable half.** `activate`/`rollback` schedule `configuration.apply` inside the
 *    apply transaction. This dispatcher claims the row from the outbox; a failed publish
 *    throws so the outbox retries with backoff and finally dead-letters the message for
 *    an operator. Nothing depends on the request having survived.
 * 2. **Fast half.** A successful delivery drops this instance's caches and publishes the
 *    revision on the Redis channel, so the other instances drop theirs immediately
 *    instead of waiting for their TTL.
 *
 * The revision is **read from the database at delivery time**, never trusted from the
 * payload: a retry after a later activation announces the revision the database actually
 * holds, and the log line lets an operator compare it with the one the apply reported.
 */
@Injectable()
export class ConfigurationInvalidationDispatcher
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(
    ConfigurationInvalidationDispatcher.name,
  );
  private timer?: ReturnType<typeof setInterval>;
  private subscription: { close: () => Promise<void> } | null = null;
  private draining = false;

  constructor(
    private readonly cacheInvalidation: CacheInvalidationService,
    private readonly prisma: PrismaService,
    @Optional() @Inject(redisTokens.client) private readonly redis?: Redis,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.drain().catch((error: unknown) => {
        this.logger.warn(
          `configuration_invalidation_drain_failed reason=${errorText(error)}`,
        );
      });
    }, drainIntervalMs);
    this.timer.unref?.();
    void this.drain().catch((error: unknown) => {
      this.logger.warn(
        `configuration_invalidation_drain_failed reason=${errorText(error)}`,
      );
    });
    if (this.redis !== undefined) {
      void startConfigurationInvalidationSubscriber({
        source: this.redis,
        logger: {
          warn: (message) => this.logger.warn(message),
          log: (message) => this.logger.log(message),
        },
      }).then((subscription) => {
        this.subscription = subscription;
      });
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription !== null) await subscription.close();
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

  /** One delivery; exported for the unit tests and the integration spec. */
  async dispatchOne(): Promise<'idle' | 'succeeded' | 'retry' | 'dead-letter'> {
    return this.cacheInvalidation.dispatchOne(
      configurationInvalidationNamespace,
      async () => {
        const revision = settingsRevisionNumber(
          await readSettingsRevision(this.prisma),
        );
        // This instance served the pre-apply listing from its own caches until now.
        invalidateConfigurationCaches();
        if (this.redis !== undefined) {
          /*
            A broker that is down must not be recorded as "the others were told": the
            throw sends the row back to the outbox, which retries with backoff and
            dead-letters after its budget - the visible signal this finding asked for.
            Local caches are already dropped, so the retry is harmless.
          */
          const published = await publishConfigurationInvalidation(this.redis, {
            version: 1,
            originId: configurationInvalidationInstanceId,
            revision,
          });
          if (!published) {
            throw new Error('CONFIGURATION_INVALIDATION_PUBLISH_FAILED');
          }
        }
        this.logger.log(`configuration_invalidation_delivered revision=${revision}`);
      },
    );
  }
}
