import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { redisTokens } from '../redis/redis.tokens';
import { AdminConfigRealtimeHub } from './admin-config-realtime.hub';
import {
  startAdminConfigRealtimeSubscriber,
  type AdminConfigRealtimeMessage,
} from './admin-config-realtime.bridge';

/**
 * W1.12 (`BA-xcut-16`): every API instance listens for admin configuration changes
 * committed by the others and rebroadcasts them to its own sockets.
 *
 * Only the API mounts it in practice — the worker has no sockets — but it lives in
 * `AdminRealtimeModule` (global) for the same reason the settings subscriber lives in
 * its module: the module graph, not a hand-written list, decides who listens.
 *
 * Fail-open like the publisher: no Redis, a rejected subscription or a reconnect
 * means this instance simply learns about the change the way it did before — when
 * an admin reloads the screen. `subscribeRedisChannel` retries every 30 s.
 */
@Injectable()
export class AdminConfigRealtimeSubscriberService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AdminConfigRealtimeSubscriberService.name);
  private subscription: { close: () => Promise<void> } | null = null;

  constructor(
    private readonly hub: AdminConfigRealtimeHub,
    @Optional() @Inject(redisTokens.client) private readonly redis?: Redis,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.redis === undefined) return;
    this.subscription = await startAdminConfigRealtimeSubscriber({
      source: this.redis,
      logger: {
        warn: (message) => this.logger.warn(message),
        log: (message) => this.logger.log(message),
      },
      apply: (message) => this.apply(message),
    });
  }

  /** Applies one remote change: rebroadcast to this instance's sockets. */
  apply(message: AdminConfigRealtimeMessage): void {
    for (const entry of message.entries) {
      this.hub.publish(entry);
    }
  }

  async onModuleDestroy(): Promise<void> {
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription !== null) {
      await subscription.close();
    }
  }
}
