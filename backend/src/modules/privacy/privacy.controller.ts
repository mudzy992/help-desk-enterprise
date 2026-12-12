import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  StreamableFile,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import { authorizationRoleKeys, permissionKeys } from '../authorization/authorization.constants';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RequirePermissions } from '../authorization/require-permissions.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { mapPrivacyError } from './map-privacy-error';
import { privacyActorOf } from './privacy-actor';
import { PrivacyConfigurationLoader } from './privacy-configuration.loader';
import { privacyErrorCodes } from './privacy.constants';
import { PrivacyError } from './privacy.error';
import {
  CloseDataSubjectRequestDto,
  CreateDataSubjectRequestDto,
  ExtendDataSubjectRequestDto,
  ListDataSubjectRequestsQueryDto,
  UpdateDataSubjectRequestDto,
} from './requests/data-subject-request.dto';
import { DataSubjectRequestsService } from './requests/data-subject-requests.service';
import { LegalHoldService } from './legal-hold/legal-hold.service';
import {
  LegalHoldReasonDto,
  LegalHoldTargetParamDto,
  RetentionCategoryParamDto,
  RetentionRunsQueryDto,
} from './retention/retention.dto';
import { RetentionQueueService } from './retention/retention-queue.service';
import { RetentionService } from './retention/retention.service';
import { AnonymizationIdParamDto, IdentityCodeDto, RequestAnonymizationDto } from './anonymization/anonymization.dto';
import { AnonymizationRequestService } from './anonymization/anonymization-request.service';
import { AnonymizationService } from './anonymization/anonymization.service';
import { CreatePrivacyExportDto } from './export/export.dto';
import { PrivacyOutboxDispatcher } from './outbox/privacy-outbox.dispatcher';
import { PrivacyExportService } from './export/export.service';
import { PrivacyIdentityConfirmer } from './privacy-identity-confirmer';
import { ProcessingRecordService } from './record/processing-record.service';
import {
  PrivacyErasureQueryDto,
  PrivacyExportQueryDto,
  PrivacyListingQueryDto,
} from './listing/privacy-page.dto';

/**
 * Paket 2.6 (§4): register of data subject requests. Reading needs
 * `privacy.view` (ADMIN, SUPER_ADMIN); changes need `privacy.manage`.
 */
@Controller('privacy')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
export class PrivacyController {
  constructor(
    private readonly requestsService: DataSubjectRequestsService,
    private readonly configurationLoader: PrivacyConfigurationLoader,
    private readonly retentionService: RetentionService,
    private readonly retentionQueue: RetentionQueueService,
    private readonly legalHoldService: LegalHoldService,
    private readonly anonymizationService: AnonymizationService,
    private readonly anonymizationRequests: AnonymizationRequestService,
    private readonly exportService: PrivacyExportService,
    private readonly outboxDispatcher: PrivacyOutboxDispatcher,
    private readonly identityConfirmer: PrivacyIdentityConfirmer,
    private readonly recordService: ProcessingRecordService,
  ) {}

  @Get('requests')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  listRequests(@Query() query: ListDataSubjectRequestsQueryDto) {
    return this.call(() => this.requestsService.list(query.scope ?? 'open', new Date(), query));
  }

  @Get('requests/:id')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  getRequest(@Param('id') id: string) {
    return this.call(() => this.requestsService.get(id));
  }

  @Post('requests')
  @RequirePermissions(permissionKeys.privacyManage)
  createRequest(@Body() body: CreateDataSubjectRequestDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(() => this.requestsService.create(body, privacyActorOf(request)));
  }

  @Patch('requests/:id')
  @RequirePermissions(permissionKeys.privacyManage)
  updateRequest(
    @Param('id') id: string,
    @Body() body: UpdateDataSubjectRequestDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(() => this.requestsService.update(id, body, privacyActorOf(request)));
  }

  @Post('requests/:id/extend')
  @HttpCode(200)
  @RequirePermissions(permissionKeys.privacyManage)
  extendRequest(
    @Param('id') id: string,
    @Body() body: ExtendDataSubjectRequestDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(() => this.requestsService.extend(id, body.reason, privacyActorOf(request)));
  }

  @Post('requests/:id/close')
  @HttpCode(200)
  @RequirePermissions(permissionKeys.privacyManage)
  closeRequest(
    @Param('id') id: string,
    @Body() body: CloseDataSubjectRequestDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(() => this.requestsService.close(id, body, privacyActorOf(request)));
  }

  // --- §7 Retention -------------------------------------------------------

  @Get('retention')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  retentionOverview() {
    return this.call(() => this.retentionService.overview());
  }

  @Get('retention/runs')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  retentionRuns(@Query() query: RetentionRunsQueryDto) {
    return this.call(() => this.retentionService.listRuns(query));
  }

  @Get('retention/runs/:id/refs.csv')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  async retentionRunRefs(@Param('id') id: string): Promise<StreamableFile> {
    const csv = await this.call(() => this.retentionService.runRefsCsv(id));
    return new StreamableFile(Buffer.from(csv.body, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${csv.filename}"`,
    });
  }

  @Post('retention/:category/dry-run')
  @HttpCode(202)
  @RequirePermissions(permissionKeys.privacyManage)
  retentionDryRun(@Param() params: RetentionCategoryParamDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(async () => {
      const queued = await this.retentionQueue.enqueue(params.category, 'DRY_RUN', privacyActorOf(request));
      await this.outboxDispatcher.nudge();
      return queued;
    });
  }

  /** Manual execution; the §7.3 gate still applies in the worker (SKIPPED without a fresh dry run). */
  @Post('retention/:category/run-now')
  @HttpCode(202)
  @RequirePermissions(permissionKeys.privacyManage)
  retentionRunNow(@Param() params: RetentionCategoryParamDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(async () => {
      const queued = await this.retentionQueue.enqueue(params.category, 'EXECUTE', privacyActorOf(request));
      await this.outboxDispatcher.nudge();
      return queued;
    });
  }

  // --- §7.4 Legal hold (ADMIN, SUPER_ADMIN) ----------------------------------
  /*
    W3.12 (`BA-privacy-01`): reading holds is `privacy.view`; setting and clearing
    one is `privacy.manage`. The catalog already described `privacy.manage` as
    "…and legal holds", so these decorators were the only place that disagreed —
    and the disagreement mattered: a read-only privacy administrator could block
    *and release* a legal hold, which is a gate on lawful erasure, not a read.
    Clearing is the sharper direction (it makes data deletable again), but granting
    is not harmless either: it keeps records past their retention policy. No new
    permission key, no migration — the contract already existed.
  */
  @Get('legal-holds')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  legalHolds(@Query() query: PrivacyListingQueryDto) {
    return this.call(() => this.legalHoldService.list(query));
  }

  @Put('legal-holds/:target/:id')
  @RequireRoles(authorizationRoleKeys.admin, authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyManage)
  setLegalHold(
    @Param() params: LegalHoldTargetParamDto,
    @Body() body: LegalHoldReasonDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(() => this.legalHoldService.set(params.target, params.id, body.reason, privacyActorOf(request)));
  }

  /** A body with the reason is required (DELETE with body — the audit records why). */
  @Delete('legal-holds/:target/:id')
  @HttpCode(204)
  @RequireRoles(authorizationRoleKeys.admin, authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyManage)
  async clearLegalHold(
    @Param() params: LegalHoldTargetParamDto,
    @Body() body: LegalHoldReasonDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<void> {
    await this.call(() => this.legalHoldService.clear(params.target, params.id, body.reason, privacyActorOf(request)));
  }

  // --- §6 Anonymization (SUPER_ADMIN, `privacy.anonymize`) --------------------

  @Get('anonymization/candidates')
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  @Header('Cache-Control', 'no-store')
  anonymizationCandidates(@Query() query: PrivacyListingQueryDto) {
    return this.call(() => this.anonymizationService.candidates(new Date(), query));
  }

  /** Blockers and dry run (counts, three examples after replacement). Not audited — reads only. */
  @Get('anonymization/users/:id/preview')
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  @Header('Cache-Control', 'no-store')
  anonymizationPreview(@Param() params: AnonymizationIdParamDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(() => this.anonymizationService.assess(params.id, privacyActorOf(request).principal.subjectId));
  }

  @Post('anonymization/users/:id')
  @HttpCode(202)
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  requestAnonymization(
    @Param() params: AnonymizationIdParamDto,
    @Body() body: RequestAnonymizationDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(async () => {
      const view = await this.anonymizationRequests.request(params.id, body, privacyActorOf(request));
      await this.outboxDispatcher.nudge();
      return view;
    });
  }

  @Get('anonymization/erasures')
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  @Header('Cache-Control', 'no-store')
  erasures(@Query() query: PrivacyErasureQueryDto) {
    return this.call(() => this.anonymizationService.listErasures(query));
  }

  @Get('anonymization/erasures/:id')
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  @Header('Cache-Control', 'no-store')
  erasure(@Param() params: AnonymizationIdParamDto) {
    return this.call(() => this.anonymizationService.getErasure(params.id));
  }

  @Post('anonymization/erasures/:id/approve')
  @HttpCode(202)
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  approveErasure(
    @Param() params: AnonymizationIdParamDto,
    @Body() body: IdentityCodeDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(async () => {
      const view = await this.anonymizationRequests.approve(params.id, body.code, privacyActorOf(request));
      await this.outboxDispatcher.nudge();
      return view;
    });
  }

  @Post('anonymization/erasures/:id/cancel')
  @RequireRoles(authorizationRoleKeys.superAdmin)
  @RequirePermissions(permissionKeys.privacyAnonymize)
  cancelErasure(@Param() params: AnonymizationIdParamDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(() => this.anonymizationRequests.cancel(params.id, privacyActorOf(request)));
  }

  // --- §5 Data-subject export (DPO / admin with `privacy.manage`) -------------

  @Post('exports')
  @HttpCode(202)
  @RequirePermissions(permissionKeys.privacyManage)
  createExport(@Body() body: CreatePrivacyExportDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(async () => {
      const { view } = await this.exportService.create(body, privacyActorOf(request));
      // W3.52: the intent is already committed with the row; this only removes the
      // wait for the dispatcher's interval. A failure here is not a lost request.
      await this.outboxDispatcher.nudge();
      return view;
    });
  }

  @Get('exports')
  @RequirePermissions(permissionKeys.privacyManage)
  @Header('Cache-Control', 'no-store')
  exports(@Query() query: PrivacyExportQueryDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(() => this.exportService.list(privacyActorOf(request).principal.subjectId, query));
  }

  @Get('exports/:id')
  @RequirePermissions(permissionKeys.privacyManage)
  @Header('Cache-Control', 'no-store')
  exportDetail(@Param() params: AnonymizationIdParamDto, @Req() request: AuthenticatedHttpRequest) {
    return this.call(() => this.exportService.get(params.id, privacyActorOf(request).principal.subjectId));
  }

  /** POST: the body carries the MFA code; only the requester, until the link expires. */
  @Post('exports/:id/download')
  @HttpCode(200)
  @RequirePermissions(permissionKeys.privacyManage)
  @Header('Cache-Control', 'no-store')
  downloadExport(
    @Param() params: AnonymizationIdParamDto,
    @Body() body: IdentityCodeDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.call(async () => {
      const actor = privacyActorOf(request);
      await this.exportService.assertDownloadable(params.id, actor.principal.subjectId);
      await this.identityConfirmer.confirm(actor, body.code);
      const { stream, filename } = await this.exportService.openDownload(params.id, actor);
      return new StreamableFile(stream, { type: 'application/zip', disposition: `attachment; filename="${filename}"` });
    });
  }

  // --- §8 Record of processing (ADMIN, SUPER_ADMIN) ---------------------------

  @Get('record')
  @RequirePermissions(permissionKeys.privacyView)
  @Header('Cache-Control', 'no-store')
  record(@Query('locale') locale?: string, @Req() request?: PrivacyRecordRequest) {
    // W3.87 (`BA-privacy-12`): the record asks for the transport of **this** request.
    // It is the only TLS fact the application can observe, and a claim about HTTPS
    // that is not tied to an observation is what the finding was about.
    return this.call(() =>
      this.recordService.build(locale === 'en' ? 'en' : 'bs', new Date(), readRequestScheme(request)),
    );
  }

  private async call<T>(action: () => Promise<T>): Promise<T> {
    try {
      const configuration = await this.configurationLoader.load();
      if (!configuration.enabled) throw new PrivacyError(privacyErrorCodes.disabled);
      return await action();
    } catch (error) {
      throw mapPrivacyError(error);
    }
  }
}

/** Only what the scheme decision needs; the header wins because the app sits behind a proxy. */
export type PrivacyRecordRequest = {
  readonly protocol?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
  readonly socket?: { readonly encrypted?: boolean };
};

/**
 * W3.87: `X-Forwarded-Proto` first (the edge terminates TLS), then the socket, then
 * the framework's `protocol`. Anything else is `null` - an unknown transport must
 * not be reported as HTTPS.
 */
export function readRequestScheme(request: PrivacyRecordRequest | undefined): string | null {
  if (request === undefined) return null;
  const header = request.headers?.['x-forwarded-proto'];
  const forwarded = Array.isArray(header) ? header[0] : header;
  const value = (forwarded ?? (request.socket?.encrypted === true ? 'https' : request.protocol) ?? '').trim();
  return value.length === 0 ? null : value.split(',')[0].trim().toLowerCase();
}
