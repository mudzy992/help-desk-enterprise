import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import {
  readSessionId,
  type AuthenticatedHttpRequest,
} from '../authentication/authenticated-request';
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
import { ApproveSupportBundleExportDto, RequestSupportBundleExportDto } from './support-bundle.dto';
import { mapObservabilityError } from './map-observability-error';
import { ObservabilityError } from './observability.error';
import { SupportBundleService } from './support-bundle.service';

@Controller('support-bundle')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(authorizationRoleKeys.superAdmin)
@RequirePermissions(permissionKeys.supportBundleExport)
export class SupportBundleController {
  constructor(private readonly supportBundleService: SupportBundleService) {}

  /** Only open, short-lived approvals are listed; terminal Redis records stay private. */
  @Get('requests')
  @Header('Cache-Control', 'no-store')
  async listRequests(
    @Req() request: AuthenticatedHttpRequest,
  ) {
    this.requireActor(request);
    try {
      return await this.supportBundleService.listOpenExportRequests();
    } catch (error) {
      throw mapObservabilityError(error);
    }
  }

  /** Start a time-limited request after a purpose-bound, fresh identity check. */
  @Post('requests')
  @Header('Cache-Control', 'no-store')
  async requestExport(
    @Req() request: AuthenticatedHttpRequest,
    @Body() body: RequestSupportBundleExportDto,
  ) {
    const actorUserId = this.requireActor(request);
    try {
      return await this.supportBundleService.requestExport({
        actorUserId,
        sessionId: readSessionId(request),
        requestId: this.requestContextId(request),
        code: readStepUpCode(request),
        reason: body.reason,
        scope: body.scope,
        auditSelection: body.auditSelection,
      });
    } catch (error) {
      throw mapObservabilityError(error);
    }
  }

  /** A distinct local SuperAdmin confirms the exact immutable scope. */
  @Post('requests/:requestId/approve')
  @Header('Cache-Control', 'no-store')
  async approveExport(
    @Req() request: AuthenticatedHttpRequest,
    @Param('requestId', new ParseUUIDPipe({ version: '4' })) requestId: string,
    @Body() body: ApproveSupportBundleExportDto,
  ) {
    const actorUserId = this.requireActor(request);
    try {
      return await this.supportBundleService.approveExport({
        requestId,
        actorUserId,
        sessionId: readSessionId(request),
        requestContextId: this.requestContextId(request),
        code: readStepUpCode(request),
        scope: body.scope,
        auditSelection: body.auditSelection,
      });
    } catch (error) {
      throw mapObservabilityError(error);
    }
  }

  /**
   * One-time download for the requester, after another fresh identity check.
   * The legacy GET /support-bundle route is intentionally not registered.
   */
  @Post('requests/:requestId/download')
  @Header('Cache-Control', 'no-store')
  async download(
    @Req() request: AuthenticatedHttpRequest,
    @Param('requestId', new ParseUUIDPipe({ version: '4' })) requestId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const actorUserId = this.requireActor(request);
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
      const archive = await this.supportBundleService.downloadApprovedExport({
        requestId,
        actorUserId,
        sessionId: readSessionId(request),
        requestContextId: this.requestContextId(request),
        code: readStepUpCode(request),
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

  private requireActor(request: AuthenticatedHttpRequest): string {
    const actorUserId = readSettingsActorUserId(request);
    if (actorUserId === null) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Authorization failed',
      });
    }
    return actorUserId;
  }

  private requestContextId(request: AuthenticatedHttpRequest): string {
    return getRequestId() ?? resolveRequestId(request.headers ?? {});
  }
}

function readStepUpCode(request: AuthenticatedHttpRequest): string | undefined {
  const code = request.headers?.['x-step-up-code']?.trim();
  return code === undefined || code.length === 0 ? undefined : code;
}
