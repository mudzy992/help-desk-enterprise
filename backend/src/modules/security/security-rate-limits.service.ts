import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { mapAccountSecurityError, AccountSecurityError } from '../authentication/security/account-security.error';
import {
  assertSecurityRateLimitConfig,
  securityRateLimitBounds,
  SecurityRateLimitConfigError,
  type SecurityRateLimitConfig,
} from '../authentication/security/security-rate-limit-config';
import { SecurityRateLimitConfigLoader } from '../authentication/security/security-rate-limit-config.loader';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { PrivilegedAuditService } from '../../common/privileged-audit/privileged-audit.service';
import { mapSettingsError } from '../settings/map-settings-error';
import { SettingsService } from '../settings/settings.service';
import { settingKeys } from '../settings/setting-keys';
import { StepUpPolicyService } from './step-up-policy.service';
import { privilegedAuditEvent } from './security-observability';
import { stepUpPurposes } from './step-up-purposes';

/*
  Paket 5.4.0-b (M2): reading and retuning the login rate limits. SUPER_ADMIN
  only, with a proof of identity (fresh passkey step-up for this purpose or a
  current TOTP code). The write is one settings batch — one reason, one
  transaction — so the change is versioned and auditable like every other
  settings mutation, and the limiter picks it up on the next request.
*/

// W2.48 (`BA-security-04`): the purpose is defined once, in the server registry.
export const rateLimitsStepUpPurpose = stepUpPurposes.rateLimitsChange;

export type SecurityRateLimitsUpdateInput = {
  readonly config: SecurityRateLimitConfig;
  readonly reason: string;
  readonly code?: string;
};

const configKeysByField = {
  accountWindowSeconds: settingKeys.privateSecurityRateLimitsAccountWindowSeconds,
  accountDelayStartsAfterFailures: settingKeys.privateSecurityRateLimitsAccountDelayStartsAfterFailures,
  accountDelayBaseMilliseconds: settingKeys.privateSecurityRateLimitsAccountDelayBaseMilliseconds,
  accountDelayMaxMilliseconds: settingKeys.privateSecurityRateLimitsAccountDelayMaxMilliseconds,
  ipMaxFailures: settingKeys.privateSecurityRateLimitsIpMaxFailures,
  ipWindowSeconds: settingKeys.privateSecurityRateLimitsIpWindowSeconds,
  otherMaxFailures: settingKeys.privateSecurityRateLimitsOtherMaxFailures,
  otherWindowSeconds: settingKeys.privateSecurityRateLimitsOtherWindowSeconds,
} as const;

@Injectable()
export class SecurityRateLimitsService {
  private readonly logger = new Logger(SecurityRateLimitsService.name);
  constructor(
    private readonly settingsService: SettingsService,
    private readonly configLoader: SecurityRateLimitConfigLoader,
    private readonly stepUpPolicy: StepUpPolicyService,
    private readonly privilegedAudit: PrivilegedAuditService,
  ) {}

  async current(): Promise<{ config: SecurityRateLimitConfig; bounds: typeof securityRateLimitBounds }> {
    return { config: await this.configLoader.load(), bounds: securityRateLimitBounds };
  }

  async update(
    caller: { readonly subjectId: string; readonly sessionId: string | null },
    input: SecurityRateLimitsUpdateInput,
  ): Promise<{ config: SecurityRateLimitConfig }> {
    let config: SecurityRateLimitConfig;
    try {
      config = assertSecurityRateLimitConfig(input.config);
    } catch (error) {
      if (error instanceof SecurityRateLimitConfigError) {
        throw new BadRequestException({ code: 'RATE_LIMITS_INVALID', message: error.message });
      }
      throw error;
    }

    await this.stepUpPolicy.assertConfirmed({
      caller,
      purpose: rateLimitsStepUpPurpose,
      code: input.code,
      requireLocalSuperAdmin: true,
    });

    try {
      await this.settingsService.setSettingValues(
        (Object.keys(configKeysByField) as Array<keyof typeof configKeysByField>).map((field) => ({
          key: configKeysByField[field],
          value: config[field],
        })),
        { reason: input.reason, actorUserId: caller.subjectId },
      );
    } catch (error) {
      // The batch is all-or-nothing; a validation problem surfaces as 400.
      if (error instanceof AccountSecurityError) mapAccountSecurityError(error);
      throw mapSettingsError(error);
    }

    await this.audit(caller.subjectId, config);
    return { config: await this.configLoader.load() };
  }

  /**
   * The change is versioned by the settings module; this adds the auth trail.
   * W2.24 (`BA-security-03`): the trail is durable — a failed write becomes an
   * intent and is replayed, instead of vanishing from the record of a change that
   * weakens login protection.
   */
  private async audit(actorUserId: string, config: SecurityRateLimitConfig): Promise<void> {
    const outcome = await this.privilegedAudit.record({
      action: auditLogActions.authRateLimitsChanged,
      entityType: 'user',
      entityId: actorUserId,
      actorUserId,
      metadata: {
        ipMaxFailures: config.ipMaxFailures,
        ipWindowSeconds: config.ipWindowSeconds,
        accountDelayStartsAfterFailures: config.accountDelayStartsAfterFailures,
        otherMaxFailures: config.otherMaxFailures,
      } as never,
    });
    if (outcome !== 'delivered') {
      /*
        W2.66 (`BA-security-11`): this line used to say only "pending" or
        "unavailable" — no actor, no action, no failure class — so a degraded
        trail during a rate-limit change could not be correlated with the change
        or counted by an alarm. The privileged-audit health card already alarms on
        the same signal; this record names the change it belongs to.
      */
      this.logger.warn(
        privilegedAuditEvent({
          action: auditLogActions.authRateLimitsChanged,
          actorUserId,
          outcome,
        }),
      );
    }
  }
}
