import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  StreamableFile,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import {
  authorizationRoleKeys,
  permissionKeys,
} from '../authorization/authorization.constants';
import { RequireOrganizationalUnitScope } from '../authorization/require-organizational-unit-scope.decorator';
import { RequirePermissions } from '../authorization/require-permissions.decorator';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { readAuditRequestId } from '../audit-log/read-audit-request-id';
import { readSettingsActorUserId } from '../settings/read-settings-actor-user-id';
import {
  ExportReportPackQueryDto,
  ReportScopeQueryDto,
} from './dto/report-query.dto';
import {
  ExportReportTrendsQueryDto,
  RecordReportPdfPrintIntentDto,
  ReportTrendsQueryDto,
} from './dto/report-trends-query.dto';
import { mapReportsError } from './map-reports-error';
import { parseReportPackSlug } from './parse-report-pack-slug';
import { ReportsService } from './reports.service';
import { ReportTrendsService } from './trends/report-trends.service';

@Controller('reports')
/*
  W2.56 (`BA-authorization-07`): one policy guard, one decision. `OuAccessGuard`
  ran the *same* evaluation a second time; because the SuperAdmin bypass audit is
  deduplicated per request, only the first write survived — so a second evaluator
  with different requirements could have decided the request while the audit
  recorded the other one. The class already declares
  `@RequireOrganizationalUnitScope`, and `RoleGuard` reads that metadata itself
  (`readAuthorizationRequirements` turns it into `requireOrganizationalUnitScope`),
  so the OU scope is still enforced — by one guard.
*/
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(authorizationRoleKeys.admin, authorizationRoleKeys.superAdmin)
@RequirePermissions(permissionKeys.reportsExport, permissionKeys.auditExport)
@RequireOrganizationalUnitScope({ field: 'organizationalUnitId' })
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class ReportsController {
  constructor(
    private readonly reportsService: ReportsService,
    private readonly trendsService: ReportTrendsService,
  ) {}

  @Get('packs')
  @Header('Cache-Control', 'no-store')
  // The OU scope guard applies to the whole controller, so the list also names a unit.
  listPacks(@Query() _query: ReportScopeQueryDto) {
    return this.listPacksInternal();
  }

  private async listPacksInternal() {
    try {
      return await this.reportsService.listPacks();
    } catch (error) {
      throw mapReportsError(error);
    }
  }

  @Get('packs/:packSlug/preview')
  @Header('Cache-Control', 'no-store')
  async previewPack(
    @Param('packSlug') packSlug: string,
    @Query() query: ReportScopeQueryDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    const actorUserId = readSettingsActorUserId(request);
    if (actorUserId === null) throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Authorization failed' });
    try {
      // W7.108 (`BA-reports-18`): a preview is a read audit, so the request id
      // travels with it like it does for the export.
      return await this.reportsService.previewPack(
        { ...query, pack: parseReportPackSlug(packSlug) },
        actorUserId,
        readAuditRequestId(request.headers),
      );
    } catch (error) {
      throw mapReportsError(error);
    }
  }

  @Get('packs/:packSlug')
  @Header('Cache-Control', 'no-store')
  async exportPack(
    @Param('packSlug') packSlug: string,
    @Query() query: ExportReportPackQueryDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<StreamableFile> {
    const actorUserId = readSettingsActorUserId(request);
    if (actorUserId === null) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Authorization failed',
      });
    }
    try {
      const exported = await this.reportsService.exportPack(
        { ...query, pack: parseReportPackSlug(packSlug) },
        actorUserId,
        readAuditRequestId(request.headers),
      );
      return new StreamableFile(Buffer.from(exported.content, 'utf8'), {
        type: exported.contentType,
        disposition: `attachment; filename="${exported.fileName}"`,
      });
    } catch (error) {
      throw mapReportsError(error);
    }
  }

  @Get('bottlenecks')
  @Header('Cache-Control', 'no-store')
  bottleneck(@Query() query: ReportScopeQueryDto) {
    return this.reportsService.bottleneck(query).catch((error) => {
      throw mapReportsError(error);
    });
  }

  @Get('dashboard')
  @Header('Cache-Control', 'no-store')
  dashboard(@Query() query: ReportScopeQueryDto) {
    return this.reportsService.dashboard(query).catch((error) => {
      throw mapReportsError(error);
    });
  }

  /** Paket 2.5 (§4.4): every trend series in one response. */
  @Get('trends')
  @Header('Cache-Control', 'no-store')
  trends(@Query() query: ReportTrendsQueryDto) {
    return this.trendsService.trends(query).catch((error) => {
      throw mapReportsError(error);
    });
  }

  @Get('trends/export')
  @Header('Cache-Control', 'no-store')
  async exportTrends(
    @Query() query: ExportReportTrendsQueryDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<StreamableFile> {
    const actorUserId = requireActor(request);
    const { format, ...filters } = query;
    try {
      const exported = await this.trendsService.exportTrends(
        filters,
        format,
        actorUserId,
        readAuditRequestId(request.headers),
      );
      return new StreamableFile(Buffer.from(exported.content, 'utf8'), {
        type: exported.contentType,
        disposition: `attachment; filename="${exported.fileName}"`,
      });
    } catch (error) {
      throw mapReportsError(error);
    }
  }

  /**
   * Design §6 / W7.107 (BA-reports-17): „Save as PDF” happens in the browser,
   * so this route records a **print intent** — not a finished export. The name
   * keeps the audit honest: `POST /reports/pdf-print-intents`.
   */
  @Post('pdf-print-intents')
  @HttpCode(204)
  async recordPdfPrintIntent(
    @Body() body: RecordReportPdfPrintIntentDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<void> {
    const actorUserId = requireActor(request);
    try {
      await this.trendsService.recordPdfPrintIntent(body, actorUserId, readAuditRequestId(request.headers));
    } catch (error) {
      throw mapReportsError(error);
    }
  }
}

function requireActor(request: AuthenticatedHttpRequest): string {
  const actorUserId = readSettingsActorUserId(request);
  if (actorUserId === null) {
    throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Authorization failed' });
  }
  return actorUserId;
}
