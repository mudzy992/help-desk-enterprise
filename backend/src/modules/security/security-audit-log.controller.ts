import {
  Controller,
  Get,
  Header,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { cuidParamPattern } from '../../common/validation/cuid-param.pipe';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import { AuditLogService } from '../audit-log/audit-log.service';
import {
  auditCursorMaxLength,
  auditCursorPattern,
  auditLogListDefaultTake,
  auditLogListMaxTake,
} from '../audit-log/audit-log.constants';
import { mapAuditLogError } from '../audit-log/map-audit-log-error';
import {
  securityJournalActionMaxLength,
  securityJournalActions,
} from './security-journal-query';
import { SecurityJournalQueryGuard } from './security-journal-query.guard';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';

/*
  Paket 5.4.0-d (M6): the admin security journal — a filtered view over the
  existing tamper-evident audit log, restricted to `auth.` actions.

  * the `auth.` prefix is pinned in the query itself, so no filter value can
    widen it to another event class; an explicit `action` filter must start
    with `auth.` or the request is refused;
  * `userId` matches the **target** user (`entityId`) or the **actor**
    (`actorUserId`) of the entry — the semantics are documented on the screen;
  * the global cross-OU view (it includes login failures, which have no OU) is
    SUPER_ADMIN-only; a regular ADMIN gets 403 and the UI shows the forbidden
    state. The OU-scoped `/audit-logs` endpoint is untouched;
  * cursor pagination reuses the audit-log pattern (`take` + `cursor`);
  * no export and no retention logic of its own — the privacy module's
    retention applies to these rows exactly as to every other audit row.
*/

export class SecurityAuditLogQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(auditLogListMaxTake)
  take?: number;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(auditCursorMaxLength)
  @Matches(auditCursorPattern)
  cursor?: string;

  /*
    W2.52 (`BA-security-08`): the filter is the **catalogue**, not a shape. An action the audit
    registry does not know cannot exist in the journal, so "unknown" is a transport error instead of
    a legitimate-looking query that scans the table for nothing.
  */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(securityJournalActionMaxLength)
  @IsIn(securityJournalActions, { message: 'action must be a registered auth action' })
  action?: string;

  /*
    W2.52: a user id in this product is a cuid (`User.id @default(cuid())`, W2.45). A session id, an
    e-mail or a free-text search is refused here, before the repository builds the `entityId OR
    actorUserId` predicate.
  */
  @IsOptional()
  @IsString()
  @Matches(cuidParamPattern, { message: 'userId must be a user id' })
  userId?: string;
}

@Controller('security/audit-log')
@UseGuards(SessionAuthenticationGuard, RoleGuard, SecurityJournalQueryGuard)
@RequireRoles(authorizationRoleKeys.superAdmin)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class SecurityAuditLogController {
  constructor(private readonly auditLogService: AuditLogService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Query() query: SecurityAuditLogQueryDto) {
    try {
      return await this.auditLogService.listAuthSecurityEvents({
        action: query.action ?? null,
        userId: query.userId ?? null,
        take: query.take ?? auditLogListDefaultTake,
        cursor: query.cursor ?? null,
      });
    } catch (error) {
      /*
        W2.52 (`BA-security-08`): the journal answered a refused cursor with a 500, because
        `AuditLogError` is not an `HttpException` and this controller never mapped it — the
        documentation said 400 while the route said "internal server error". The mapping now
        happens where the error leaves this module, so a bad cursor is a 400 with its code.
      */
      throw mapAuditLogError(error);
    }
  }
}
