import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import {
  type AuthenticatedHttpRequest,
  readAuthenticatedPrincipal,
  readSessionId,
} from '../authentication/authenticated-request';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';
import {
  BulkPasswordResetService,
  type BulkPasswordResetOperation,
  type BulkPasswordResetResult,
} from './bulk-password-reset.service';

/*
  Paket 5.4.0-d (M5): `POST /security/bulk-password-reset` — SuperAdmin only,
  with a fresh proof of identity (passkey step-up for the `bulk-password-reset`
  purpose, obtained through `POST /security/identity/passkey/verify`, or a
  current TOTP code). The rate-limit marker uses another purpose and is
  therefore not accepted here.

  W2.23 (`BA-security-02`): the status code carries the outcome. A run where every
  target was durably blocked and every accelerator ran answers `200 COMPLETE`; a
  run that needs a repeat answers `202 PARTIAL` with the counters — a partial run
  must never look like a finished one. The body shape is unchanged apart from the
  additive `pendingUsers`/`status` fields, so existing clients keep working.
*/

/** Minimal response surface: only the status line is set, Nest still serializes. */
type StatusResponse = { status(code: number): unknown };

/*
  W2.51 (`BA-security-07`): a `cuid()` as Prisma generates it. The parameter is validated before it
  reaches a query, so a malformed or hostile id is a plain `404` and never a database round-trip.
*/
const operationIdPattern = /^[a-z0-9]{20,40}$/i;

export class BulkPasswordResetDto {
  /** Current TOTP code; omit it when a fresh passkey step-up was used. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  code?: string;
}

@Controller('security/bulk-password-reset')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(authorizationRoleKeys.superAdmin)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class BulkPasswordResetController {
  constructor(
    private readonly bulkPasswordResetService: BulkPasswordResetService,
  ) {}

  @Post()
  @HttpCode(200)
  async execute(
    @Req() request: AuthenticatedHttpRequest,
    @Body() body: BulkPasswordResetDto,
    @Res({ passthrough: true }) response: StatusResponse,
  ): Promise<BulkPasswordResetResult> {
    const principal = readAuthenticatedPrincipal(request);
    if (principal === null) {
      throw new UnauthorizedException({ code: 'SESSION_NOT_FOUND' });
    }
    const result = await this.bulkPasswordResetService.execute(
      { subjectId: principal.subjectId, sessionId: readSessionId(request) },
      { code: body.code },
    );
    if (result.status !== 'COMPLETE') response.status(202);
    return result;
  }

  /*
    W2.51 (`BA-security-07`): the operator's read side. The response of a run can be lost (a
    proxy timeout, a restarted process), and the durable manifest is then the only place the
    outcome exists — so it is readable, PII-free and independent of the response that started it.
  */
  @Get()
  async operations(): Promise<{ readonly operations: readonly Omit<BulkPasswordResetOperation, 'targets'>[] }> {
    return { operations: await this.bulkPasswordResetService.recentOperations() };
  }

  @Get(':operationId')
  async operation(@Param('operationId') operationId: string): Promise<BulkPasswordResetOperation> {
    const id = operationId.trim();
    const operation = operationIdPattern.test(id)
      ? await this.bulkPasswordResetService.operation(id)
      : null;
    if (operation === null) {
      // Same answer for "never existed" and "not readable": an id is not an oracle.
      throw new NotFoundException({ code: 'BULK_RESET_OPERATION_NOT_FOUND' });
    }
    return operation;
  }
}
