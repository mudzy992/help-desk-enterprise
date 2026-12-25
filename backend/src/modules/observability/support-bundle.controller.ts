import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import {
  authorizationRoleKeys,
  permissionKeys,
} from '../authorization/authorization.constants';
import { RequirePermissions } from '../authorization/require-permissions.decorator';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { getRequestId } from '../../common/request-context/request-context.storage';
import { resolveRequestId } from '../../common/request-context/resolve-request-id';
import { readSettingsActorUserId } from '../settings/read-settings-actor-user-id';
import { mapObservabilityError } from './map-observability-error';
import { ObservabilityError } from './observability.error';
import { SupportBundleService } from './support-bundle.service';

@Controller('support-bundle')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(authorizationRoleKeys.superAdmin)
@RequirePermissions(permissionKeys.supportBundleExport)
export class SupportBundleController {
  constructor(private readonly supportBundleService: SupportBundleService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async download(
    @Req() request: AuthenticatedHttpRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const actorUserId = readSettingsActorUserId(request);
    if (actorUserId === null) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Authorization failed',
      });
    }

    const abortController = new AbortController();
    const nodeRequest = request as unknown as Request;
    const abortForDisconnect = (): void => {
      abortController.abort(new Error('Support bundle download was disconnected'));
    };
    const onResponseClose = (): void => {
      if (!response.writableEnded) abortForDisconnect();
    };
    const detachRequestListeners = (): void => {
      nodeRequest.removeListener('aborted', abortForDisconnect);
      response.removeListener('close', onResponseClose);
    };
    nodeRequest.once('aborted', abortForDisconnect);
    response.once('close', onResponseClose);

    try {
      const archive = await this.supportBundleService.createArchive({
        actorUserId,
        requestId: getRequestId() ?? resolveRequestId(request.headers),
        signal: abortController.signal,
      });
      if (abortController.signal.aborted) {
        await archive.cleanup();
        throw abortController.signal.reason;
      }

      const cleanup = (): void => {
        detachRequestListeners();
        void archive.cleanup().catch(() => undefined);
      };
      response.once('finish', cleanup);
      response.once('close', () => {
        if (!response.writableEnded) {
          abortForDisconnect();
          archive.stream.destroy(abortController.signal.reason as Error);
        }
        cleanup();
      });
      archive.stream.once('close', cleanup);
      archive.stream.once('error', cleanup);

      return new StreamableFile(archive.stream, {
        type: archive.contentType,
        disposition: `attachment; filename="${archive.fileName}"`,
      });
    } catch (error) {
      detachRequestListeners();
      if (!response.headersSent && typeof response.setHeader === 'function') {
        response.setHeader('Cache-Control', 'no-store');
        if (
          error instanceof ObservabilityError &&
          error.retryAfterSeconds !== undefined
        ) {
          response.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
      }
      throw mapObservabilityError(error);
    }
  }
}
