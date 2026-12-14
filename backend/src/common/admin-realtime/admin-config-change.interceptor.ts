import {
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  NestInterceptor,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { Reflector } from '@nestjs/core';
import { Observable, tap } from 'rxjs';
import type { AuthenticatedHttpRequest } from '../../modules/authentication/authenticated-request';
import { readAuthenticatedPrincipal } from '../../modules/authentication/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { redisTokens } from '../redis/redis.tokens';
import { AdminConfigRealtimeHub } from './admin-config-realtime.hub';
import {
  buildAdminConfigRealtimeMessage,
  publishAdminConfigRealtime,
  type AdminConfigRealtimePublisher,
} from './admin-config-realtime.bridge';
import { adminConfigDomainsMetadataKey } from './admin-config-domain.metadata';
import { isAdminConfigRequestUnchanged } from './admin-config-request-outcome';
import type {
  AdminConfigDomain,
  AdminConfigUpdatedPayload,
} from './admin-config-realtime.types';

const actionByMethod: Readonly<Record<string, AdminConfigUpdatedPayload['action']>> = {
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};

type RequestLike = AuthenticatedHttpRequest & { readonly method?: string };

@Injectable()
export class AdminConfigChangeInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AdminConfigChangeInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly hub: AdminConfigRealtimeHub,
    private readonly prisma: PrismaService,
    /*
      W1.12 (`BA-xcut-16`): optional and last, so every existing construction — unit
      tests, older module graphs — keeps working. Without it the hub still publishes
      locally; the change just does not leave this process, exactly as before.
    */
    @Optional() @Inject(redisTokens.client) private readonly redis?: Redis,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<RequestLike>();
    const action = actionByMethod[(request.method ?? 'GET').toUpperCase()];
    const domains =
      this.reflector.getAllAndOverride<AdminConfigDomain[] | undefined>(
        adminConfigDomainsMetadataKey,
        [context.getHandler(), context.getClass()],
      ) ?? [];
    if (action === undefined || domains.length === 0) {
      return next.handle();
    }
    return next.handle().pipe(
      tap(() => {
        /*
          W2.62 (`BA-groups-10`): a handler that wrote nothing marks the request,
          and the suffix "…updated" is then a lie every admin screen would act on.
        */
        const written = domains.filter(
          (domain) => !isAdminConfigRequestUnchanged(request, domain),
        );
        if (written.length === 0) return;
        void this.publish(written, action, readSubjectId(request));
      }),
    );
  }

  private async publish(
    domains: readonly AdminConfigDomain[],
    action: AdminConfigUpdatedPayload['action'],
    actorUserId: string | null,
  ): Promise<void> {
    let actorName: string | null = null;
    try {
      actorName =
        actorUserId === null
          ? null
          : ((
              await this.prisma.user.findUnique({
                where: { id: actorUserId },
                select: { displayName: true },
              })
            )?.displayName ?? null);
    } catch {
      this.logger.warn('admin_config_actor_lookup_failed');
    }
    const occurredAt = new Date().toISOString();
    const payloads = domains.map((domain) => ({
      domain,
      action,
      actorUserId,
      actorName,
      occurredAt,
    }));
    for (const payload of payloads) {
      this.hub.publish(payload);
    }
    /*
      W1.12 (`BA-xcut-16`): the local sockets above are only this instance. The bridge
      tells the others, and they rebroadcast the same payload to their own sockets.
      Fire-and-forget by design — the response is already on its way, and Redis being
      down must never fail an admin's mutation.
    */
    void publishAdminConfigRealtime(
      this.redis as AdminConfigRealtimePublisher | undefined,
      buildAdminConfigRealtimeMessage(payloads),
    ).catch(() => undefined);
  }
}

function readSubjectId(request: RequestLike): string | null {
  return readAuthenticatedPrincipal(request)?.subjectId ?? null;
}
