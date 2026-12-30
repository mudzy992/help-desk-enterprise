import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type {
  SupportBundleExportArchive,
  SupportBundleExportDeliveryOutcome,
} from './observability.types';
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
import { observabilityErrorCodes } from './observability.constants';
import { SupportBundleService } from './support-bundle.service';

@Controller('support-bundle')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(authorizationRoleKeys.superAdmin)
@RequirePermissions(permissionKeys.supportBundleExport)
export class SupportBundleController {
  private readonly logger = new Logger(SupportBundleController.name);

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
    const requestContextId = this.requestContextId(request);
    const abortController = new AbortController();
    const nodeRequest = request as unknown as Request;
    let archive: SupportBundleExportArchive | null = null;
    let bytesSent = 0;
    let deliveryStarted = false;
    let deliverySettled = false;
    let archiveCleaned = false;
    let deliverySettlement: Promise<void> | null = null;
    let onArchiveAbort: (() => void) | null = null;
    const abortForDisconnect = (): void => {
      if (!abortController.signal.aborted) {
        abortController.abort(new Error('Support bundle download was disconnected'));
      }
    };
    const detachRequestListeners = (): void => {
      nodeRequest.removeListener('aborted', abortForDisconnect);
      response.removeListener('close', onResponseClose);
      if (onArchiveAbort !== null) {
        abortController.signal.removeEventListener('abort', onArchiveAbort);
      }
    };
    const cleanupArchive = (): void => {
      if (archiveCleaned || archive === null) return;
      archiveCleaned = true;
      detachRequestListeners();
      void archive.cleanup().catch(() => undefined);
    };
    const settleDelivery = (
      outcome: SupportBundleExportDeliveryOutcome,
    ): Promise<void> => {
      if (deliverySettlement !== null) return deliverySettlement;
      if (archive === null) return Promise.resolve();
      deliverySettled = true;
      deliverySettlement = archive
        .recordDeliveryOutcome(outcome)
        .catch(() => {
          // The response is already committed; keep the failure category useful
          // without copying raw database/driver errors into operational logs.
          this.logger.error('support_bundle_download_audit_write_failed');
        })
        .finally(cleanupArchive);
      return deliverySettlement;
    };
    const onResponseClose = (): void => {
      if (response.writableFinished === true) return;
      abortForDisconnect();
      if (archive === null || !deliveryStarted) return;
      void settleDelivery({ outcome: 'interrupted', bytes: bytesSent });
      if (!archive.stream.destroyed) {
        archive.stream.destroy(abortController.signal.reason as Error);
      }
    };
    nodeRequest.once('aborted', abortForDisconnect);
    response.once('close', onResponseClose);

    try {
      archive = await this.supportBundleService.downloadApprovedExport({
        requestId,
        actorUserId,
        sessionId: readSessionId(request),
        requestContextId,
        code: readStepUpCode(request),
        signal: abortController.signal,
      });
      await archive.recordDeliveryStarted();
      deliveryStarted = true;
      if (abortController.signal.aborted) {
        await settleDelivery({ outcome: 'interrupted', bytes: 0 });
        throw abortController.signal.reason;
      }

      const downloadStartedAtMs = Date.now();
      archive.stream.on('data', (chunk: unknown) => {
        if (typeof chunk === 'string') bytesSent += Buffer.byteLength(chunk);
        else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
          bytesSent += chunk.byteLength;
        }
      });
      onArchiveAbort = (): void => {
        void settleDelivery({ outcome: 'interrupted', bytes: bytesSent });
      };
      abortController.signal.addEventListener('abort', onArchiveAbort, { once: true });
      response.once('finish', () => {
        void settleDelivery({
          outcome: 'downloaded',
          bytes: bytesSent,
          durationMs: Math.max(0, Date.now() - downloadStartedAtMs),
        });
      });
      archive.stream.once('error', (error: unknown) => {
        void settleDelivery({
          outcome: 'failed',
          reason:
            error instanceof ObservabilityError &&
            error.code === observabilityErrorCodes.timedOut
              ? 'download_timed_out'
              : 'download_stream_failed',
          bytes: bytesSent,
        });
      });
      archive.stream.once('close', () => {
        if (!archive?.stream.readableEnded) {
          void settleDelivery({ outcome: 'interrupted', bytes: bytesSent });
        }
      });

      return new StreamableFile(archive.stream, {
        type: archive.contentType,
        disposition: `attachment; filename="${archive.fileName}"`,
      });
    } catch (error) {
      if (archive !== null && !deliverySettled) {
        await settleDelivery(
          abortController.signal.aborted
            ? { outcome: 'interrupted', bytes: bytesSent }
            : {
                outcome: 'failed',
                reason: deliveryStarted
                  ? 'download_stream_failed'
                  : 'download_audit_failed',
                bytes: bytesSent,
              },
        );
      } else if (deliverySettlement !== null) {
        await deliverySettlement;
      } else {
        detachRequestListeners();
      }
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
