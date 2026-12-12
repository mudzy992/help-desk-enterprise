import { AdminConfigDomains } from '../../common/admin-realtime/admin-config-domain.decorator';
import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { permissionKeys } from '../authorization/authorization.constants';
import { RequirePermissions } from '../authorization/require-permissions.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { readSettingsActorUserId } from '../settings/read-settings-actor-user-id';
import { readSessionId } from '../authentication/authenticated-request';
import { callerIsSuperAdmin } from './caller-is-super-admin';
import { ConfigVersioningService } from './config-versioning.service';
import {
  ConfigVersionReasonDto,
  CreateConfigVersionDto,
  DiffConfigVersionQueryDto,
  ListConfigVersionsQueryDto,
  ExportConfigPackageQueryDto,
  ImportConfigPackageDto,
  RollbackConfigVersionDto,
} from './dto/config-version.dto';
import { configPackageMaxBytes } from './package/config-package.constants';
import { ConfigPackageService } from './package/config-package.service';
import {
  parseConfigPackageFile,
  parseConfigPackageMappings,
  readFlag,
} from './package/parse-import-options';
import { mapConfigVersioningError } from './map-config-versioning-error';
import { ConfigVersionAuditService } from './config-version-audit.service';
import type { JsonValue } from '../change-log/change-log.types';
import { packageEntityIdOf, readErrorCode, type RefusalContext } from './config-version-audit-context';

@Controller('config-versions')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequirePermissions(permissionKeys.configVersionRead)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class ConfigVersioningController {
  constructor(
    private readonly configVersioningService: ConfigVersioningService,
    private readonly configPackageService: ConfigPackageService,
    private readonly audit: ConfigVersionAuditService,
  ) {}

  /** Paket 2.9 (K4): dry run of an import — resolution report, nothing written. */
  @Post('import/preview')
  @RequirePermissions(permissionKeys.configVersionImport)
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1, fileSize: configPackageMaxBytes } }))
  previewImport(
    @UploadedFile() file: { buffer: Buffer } | undefined,
    @Body() body: ImportConfigPackageDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    const actorUserId = readSettingsActorUserId(request);
    return this.execute(
      async () => {
        const report = await this.configPackageService.previewImport(parseConfigPackageFile(file), {
          mappings: parseConfigPackageMappings(body.mappings),
          applyEnvironmentBound: readFlag(body.applyEnvironmentBound),
          confirmUnsigned: readFlag(body.confirmUnsigned),
        });
        // W3.92 (`BA-config-versioning-19`): a preview renders the package's content -
        // settings, templates, catalog entries - into an import report. It writes
        // nothing and used to leave nothing behind either.
        await this.audit.recordContentRead({
          actorUserId,
          entityType: 'config_package',
          entityId: packageEntityIdOf(file, report.packageId),
          metadata: {
            operation: 'import_preview',
            packageId: report.packageId,
            canImport: report.canImport === true,
            blockers: report.blockers.length,
          },
        });
        return report;
      },
      { operation: 'import_preview', actorUserId, packageFile: file },
    );
  }

  /** Paket 2.9 (K4): creates a DRAFT version from the package; never activates. */
  @Post('import')
  @RequirePermissions(permissionKeys.configVersionImport)
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1, fileSize: configPackageMaxBytes } }))
  importPackage(
    @UploadedFile() file: { buffer: Buffer } | undefined,
    @Body() body: ImportConfigPackageDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.execute(
      async () =>
        this.configPackageService.importPackage(
          parseConfigPackageFile(file),
          {
            mappings: parseConfigPackageMappings(body.mappings),
            applyEnvironmentBound: readFlag(body.applyEnvironmentBound),
            confirmUnsigned: readFlag(body.confirmUnsigned),
            releaseNotes: body.releaseNotes,
          },
          readSettingsActorUserId(request),
          // W3.65 (`BA-config-versioning-13`): accepting a package whose signature this
          // installation cannot verify needs a fresh identity proof, carried the same way
          // the export carries one - a header, never the query string or the body.
          { code: request.headers?.['x-step-up-code'], sessionId: readSessionId(request) },
        ),
      // A refused import (blocked, replayed, unsigned, unverifiable signature) is the
      // attempt an auditor wants to see; the accepted one is already an `import` row.
      { operation: 'import', actorUserId: readSettingsActorUserId(request), packageFile: file },
    );
  }

  /** Paket 2.9 (K4): environment-neutral package of one version (download). */
  @Get(':id/export')
  @RequirePermissions(permissionKeys.settingsWrite)
  exportPackage(
    @Param('id') id: string,
    @Query() query: ExportConfigPackageQueryDto,
    @Req() request: AuthenticatedHttpRequest,
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void },
  ) {
    return this.execute(async () => {
      const result = await this.configPackageService.exportPackage(
        id,
        { includeEnvironmentBound: readFlag(query.includeEnvironmentBound) },
        readSettingsActorUserId(request),
        // W3.31 (`BA-config-versioning-07`): the export needs a fresh identity
        // proof. A code travels in a header (never the query string, which is
        // written to access logs); a passkey step-up arrives as a single-use
        // marker keyed to the session, so the code may be absent.
        {
          code: request.headers?.['x-step-up-code'],
          sessionId: readSessionId(request),
        },
      );
      response.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      response.setHeader('Cache-Control', 'no-store');
      return result.body;
    }, { operation: 'export', actorUserId: readSettingsActorUserId(request), versionId: id });
    // A refused export (no identity proof, unretained snapshot) is a probing attempt
    // worth recording; the successful one is a `config_version.export` row (W3.31).
  }

  @Post()
  @RequirePermissions(permissionKeys.settingsWrite)
  create(
    @Body() body: CreateConfigVersionDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.execute(() =>
      this.configVersioningService.create(
        body.releaseNotes,
        readSettingsActorUserId(request),
      ),
    );
  }

  /**
   * W3.67 (`BA-config-versioning-15`): a page of versions, not the whole table.
   * `?limit=&cursor=&status=` narrow it down; the answer carries `hasMore`/`nextCursor`
   * so a client never infers "there is more" from a short page.
   */
  @Get()
  list(@Query() query: ListConfigVersionsQueryDto) {
    return this.execute(() => this.configVersioningService.list(query));
  }

  /** W3.28: the documented per-domain apply contract (replace / upsert / skip). */
  @Get('apply-contract')
  applyContract() {
    return this.execute(async () => this.configVersioningService.applyContract());
  }

  /** W3.28: dry run of an activation - what changes, what is deleted, what is skipped. */
  @Get(':id/apply-plan')
  applyPlan(@Param('id') id: string, @Req() request: AuthenticatedHttpRequest) {
    const actorUserId = readSettingsActorUserId(request);
    return this.execute(
      async () => {
        const plan = await this.configVersioningService.applyPlan(id);
        await this.recordVersionContentRead(actorUserId, id, { operation: 'apply_plan' });
        return plan;
      },
      { operation: 'apply_plan', actorUserId, versionId: id },
    );
  }

  @Get(':id/diff')
  diff(
    @Param('id') id: string,
    @Query() query: DiffConfigVersionQueryDto,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    const actorUserId = readSettingsActorUserId(request);
    return this.execute(
      async () => {
        const diff = await this.configVersioningService.diff(id, query.againstId);
        await this.recordVersionContentRead(actorUserId, id, {
          operation: 'diff',
          againstVersion: query.againstId ?? null,
        });
        return diff;
      },
      { operation: 'diff', actorUserId, versionId: id },
    );
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.execute(() => this.configVersioningService.get(id));
  }

  @Post(':id/validate')
  @RequirePermissions(permissionKeys.settingsWrite)
  validate(@Param('id') id: string, @Req() request: AuthenticatedHttpRequest) {
    // W3.92 (`BA-config-versioning-19`): the verdict carries an author.
    const actorUserId = readSettingsActorUserId(request);
    return this.execute(
      () => this.configVersioningService.validate(id, actorUserId),
      { operation: 'validate', actorUserId, versionId: id },
    );
  }

  @AdminConfigDomains('routing', 'sla', 'catalog')
  @Post(':id/activate')
  @RequirePermissions(permissionKeys.settingsWrite)
  activate(
    @Body() body: ConfigVersionReasonDto,
    @Param('id') id: string,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.execute(() =>
      this.configVersioningService.activate(
        id,
        body.reason,
        readSettingsActorUserId(request),
        // W3.30 (`BA-config-versioning-03`): a break-glass activation needs an
        // explicit acknowledgment *and* a SUPER_ADMIN actor, on top of the
        // installation-wide `blockActivationOnError = false`.
        {
          acknowledgeValidationErrors: body.acknowledgeValidationErrors === true,
          actorIsSuperAdmin: callerIsSuperAdmin(request),
        },
      ),
      { operation: 'activate', actorUserId: readSettingsActorUserId(request), versionId: id },
    );
  }

  @AdminConfigDomains('routing', 'sla', 'catalog')
  @Post(':id/rollback')
  @RequirePermissions(permissionKeys.settingsWrite)
  rollback(
    @Body() body: RollbackConfigVersionDto,
    @Param('id') id: string,
    @Req() request: AuthenticatedHttpRequest,
  ) {
    return this.execute(() =>
      this.configVersioningService.rollback(
        id,
        body.reason,
        readSettingsActorUserId(request),
        body.targetVersionId,
      ),
      { operation: 'rollback', actorUserId: readSettingsActorUserId(request), versionId: id },
    );
  }

  @AdminConfigDomains('routing', 'sla', 'catalog')
  @Post(':id/shadow')
  @RequirePermissions(permissionKeys.settingsWrite)
  shadow(@Param('id') id: string, @Req() request: AuthenticatedHttpRequest) {
    // W3.64 (`BA-config-versioning-12`): a shadow run is an event with an author now,
    // so the actor is read the same way activate/rollback read theirs.
    return this.execute(
      () => this.configVersioningService.shadow(id, readSettingsActorUserId(request)),
      { operation: 'shadow', actorUserId: readSettingsActorUserId(request), versionId: id },
    );
  }

  /**
   * W3.92 (`BA-config-versioning-19`): every route now says which operation it is, so a
   * refusal can be recorded by name instead of disappearing into a 4xx.
   */
  private async execute<T>(
    operation: () => Promise<T>,
    refusal?: RefusalContext,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const mapped = mapConfigVersioningError(error);
      if (refusal !== undefined) {
        await this.audit.recordRefusal({
          actorUserId: refusal.actorUserId,
          entityType: refusal.versionId === undefined ? 'config_package' : 'config_version',
          entityId:
            refusal.versionId ?? packageEntityIdOf(refusal.packageFile, null),
          metadata: {
            operation: refusal.operation,
            reason: readErrorCode(mapped),
          },
        });
      }
      throw mapped;
    }
  }

  private recordVersionContentRead(
    actorUserId: string | null,
    versionId: string,
    metadata: Record<string, JsonValue>,
  ): Promise<void> {
    return this.audit.recordContentRead({
      actorUserId,
      entityType: 'config_version',
      entityId: versionId,
      metadata: metadata as JsonValue,
    });
  }
}
