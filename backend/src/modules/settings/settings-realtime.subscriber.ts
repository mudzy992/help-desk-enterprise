import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { redisTokens } from '../../common/redis/redis.tokens';
import { SettingsRealtimeHub } from './settings-realtime.hub';
import {
  startSettingsRealtimeSubscriber,
  type SettingsRealtimeMessage,
} from './settings-realtime.bridge';

/**
 * W3.25 (`BA-settings-02`): every API/worker instance listens for settings
 * changes committed by the others and applies them locally.
 *
 * It lives in the settings module, not in the websocket gateway, because the
 * part that matters most is **not** the socket: the shared settings listing must
 * be dropped on the instance that did not write the change, whether or not that
 * instance runs a socket server (a worker reads settings too). Broadcasting is a
 * side effect of the same message.
 *
 * Fail-open in the same sense as the publisher: no Redis, a rejected
 * subscription or a reconnect means this instance simply learns about the change
 * the way it did before - on its next TTL refresh - and `subscribeRedisChannel`
 * retries every 30 s until the broker is healthy again.
 */
@Injectable()
export class SettingsRealtimeSubscriberService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SettingsRealtimeSubscriberService.name);
  private subscription: { close: () => Promise<void> } | null = null;

  constructor(
    private readonly hub: SettingsRealtimeHub,
    @Optional() @Inject(redisTokens.client) private readonly redis?: Redis,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.redis === undefined) return;
    this.subscription = await startSettingsRealtimeSubscriber({
      source: this.redis,
      logger: {
        warn: (message) => this.logger.warn(message),
        log: (message) => this.logger.log(message),
      },
      apply: (message) => this.apply(message),
    });
  }

  /** Applies one remote change: local sockets first, then nothing else to do. */
  apply(message: SettingsRealtimeMessage): void {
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
