import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { auditLogErrorCodes } from '../audit-log/audit-log.constants';
import { AuditLogError } from '../audit-log/audit-log.error';
import { mapAuditLogError } from '../audit-log/map-audit-log-error';
import { isSecurityJournalUrlWithinBudget } from './security-journal-query';

/*
  W2.52 (`BA-security-08`): the whole-URL budget is charged by a guard, not by the DTO.

  A guard runs **before** the validation pipe and therefore before the query is parsed, coerced or
  turned into a Prisma filter — the same argument the search budget uses (W7.59). The field bounds in
  the DTO already cap each value; this caps the request as a whole, which is what a duplicated
  parameter or a padded value would otherwise inflate without failing validation.

  The guard runs **after** the session and role guards, so an anonymous caller is refused as
  unauthenticated first and never learns the budget.
*/
@Injectable()
export class SecurityJournalQueryGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      readonly originalUrl?: string;
      readonly url?: string;
    }>();
    const url = request.originalUrl ?? request.url ?? '';
    if (isSecurityJournalUrlWithinBudget(url)) {
      return true;
    }
    // One code, one status, the standard body — the guard does not invent an error shape.
    throw mapAuditLogError(new AuditLogError(auditLogErrorCodes.invalidQuery));
  }
}
