import { Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthenticationUserLoader } from '../authentication/authentication-user.loader';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import { mapAccountSecurityError } from '../authentication/security/account-security.error';
import { MfaService } from '../authentication/security/mfa.service';
import { IdentityPasskeyService } from './identity-passkey.service';
import { isStepUpPurpose, type StepUpPurpose } from './step-up-purposes';

/**
 * W3.31 (`BA-config-versioning-07`): `cli` is not a proof of identity — it is the
 * operator console, which already holds the database credentials. It exists so the
 * audit entry says "this copy was taken by someone with the database password"
 * instead of pretending a TOTP was involved.
 */
export type StepUpMethod = 'passkey' | 'totp' | 'recovery' | 'cli';

export type StepUpCaller = {
  readonly subjectId: string;
  readonly sessionId: string | null;
};

/** One fail-closed proof boundary for every privileged security operation. */
@Injectable()
export class StepUpPolicyService {
  constructor(
    private readonly mfaService: MfaService,
    private readonly identityPasskeyService: IdentityPasskeyService,
    private readonly userLoader: AuthenticationUserLoader,
  ) {}

  async assertConfirmed(input: {
    readonly caller: StepUpCaller;
    /** W2.48 (`BA-security-04`): only a purpose the server registered can be satisfied. */
    readonly purpose: StepUpPurpose;
    readonly code?: string;
    readonly requireLocalSuperAdmin: boolean;
  }): Promise<StepUpMethod> {
    const purpose = input.purpose.trim();
    if (!isStepUpPurpose(purpose)) this.deny('IDENTITY_CONFIRMATION_FAILED');
    const subject = await this.userLoader.findById(input.caller.subjectId);
    if (subject === null || !subject.isActive) this.deny('USER_NOT_FOUND');
    if (
      input.requireLocalSuperAdmin &&
      (!subject.isLocalOnly || !subject.roleKeys.includes(authorizationRoleKeys.superAdmin))
    ) this.deny('IDENTITY_CONFIRMATION_REQUIRED');

    if (input.caller.sessionId !== null) {
      try {
        if (
          await this.identityPasskeyService.consumeFreshConfirmation(
            input.caller.sessionId,
            purpose,
            // W2.49 (`BA-security-05`): the marker must belong to the caller we just authorized.
            subject.id,
          )
        ) {
          return 'passkey';
        }
      } catch {
        // An ambiguous consume must never fall through to another factor: the
        // marker may already have been consumed on the dependency side.
        this.deny('IDENTITY_CONFIRMATION_FAILED');
      }
    }
    if (!(await this.mfaService.isEnabled(subject.id))) {
      this.deny('IDENTITY_CONFIRMATION_REQUIRED', 'totp');
    }
    try {
      return await this.mfaService.verify(subject, input.code?.trim() ?? '');
    } catch (error) {
      mapAccountSecurityError(error);
      throw error;
    }
  }

  private deny(code: string, method?: 'totp'): never {
    throw new UnauthorizedException({ code, ...(method ? { method } : {}) });
  }
}
