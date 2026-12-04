import { Module } from '@nestjs/common';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { SettingsModule } from '../settings/settings.module';
import { SecurityAuditWebhookStatusModule } from '../security-audit-webhook/security-audit-webhook-status.module';
import { BulkPasswordResetController } from './bulk-password-reset.controller';
import { BulkPasswordResetResumeDispatcher } from './bulk-password-reset.resume-dispatcher';
import { BulkPasswordResetService } from './bulk-password-reset.service';
import { SecurityAuditLogController } from './security-audit-log.controller';
import { SecurityJournalQueryGuard } from './security-journal-query.guard';
import { SecurityMetricsController } from './security-metrics.controller';
import { SecurityIdentityController } from './security-identity.controller';
import { SecurityRateLimitsController } from './security-rate-limits.controller';
import { IdentityPasskeyService } from './identity-passkey.service';
import { SecurityRateLimitsService } from './security-rate-limits.service';
import { StepUpPolicyService } from './step-up-policy.service';
import { StepUpPurposeService } from './step-up-purpose.service';

/**
 * Paket 5.4.0-a: the security module grows wave by wave — 5.4.0-a ships the
 * passkey step-up for sensitive actions; 5.4.0-b adds the rate-limit
 * configuration and metrics endpoints; 5.4.0-d the bulk password reset and
 * the security journal (a filtered view over the existing audit log, so
 * AuditLogModule joins the imports). It sits next to the authentication module
 * and reuses its services through the exported surface.
 */
@Module({
  // AuthorizationModule provides the AuthorizationService the RoleGuard
  // needs for the SUPER_ADMIN-only endpoints.
  imports: [AuthenticationModule, AuthorizationModule, SettingsModule, AuditLogModule, SecurityAuditWebhookStatusModule],
  controllers: [
    SecurityIdentityController,
    SecurityRateLimitsController,
    BulkPasswordResetController,
    SecurityAuditLogController,
    SecurityMetricsController,
  ],
  providers: [
    IdentityPasskeyService,
    StepUpPolicyService,
    // W2.48 (`BA-security-04`): the server-side purpose registry gate for marker issuance.
    StepUpPurposeService,
    SecurityRateLimitsService,
    BulkPasswordResetService,
    // W2.51 (`BA-security-07`): finishes an operation whose worker died mid-flight.
    BulkPasswordResetResumeDispatcher,
    // W2.52 (`BA-security-08`): the whole-URL budget for the security journal query.
    SecurityJournalQueryGuard,
  ],
  // W3.31 (`BA-config-versioning-07`): config package export consumes the same
  // fail-closed proof boundary as the rest of the privileged operations.
  exports: [IdentityPasskeyService, StepUpPolicyService],
})
export class SecurityModule {}
