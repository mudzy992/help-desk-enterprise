import {
  Controller,
  Get,
  Header,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import { RequireOrganizationalUnitScope } from '../authorization/require-organizational-unit-scope.decorator';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { SlaComplianceQueryDto } from './dto/sla-compliance-query.dto';
import { SlaComplianceService } from './sla-compliance.service';
import type { SlaComplianceResponse } from './sla-compliance.types';

@Controller('sla/compliance')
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
@RequireRoles(authorizationRoleKeys.admin)
@RequireOrganizationalUnitScope({ field: 'organizationalUnitId' })
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class SlaComplianceController {
  constructor(private readonly slaComplianceService: SlaComplianceService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  getCompliance(
    @Query() query: SlaComplianceQueryDto,
  ): Promise<SlaComplianceResponse> {
    return this.slaComplianceService.getCompliance({
      organizationalUnitId: query.organizationalUnitId,
      days: query.days,
    });
  }
}
