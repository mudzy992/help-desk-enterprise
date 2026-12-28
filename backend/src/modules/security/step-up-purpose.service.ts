import { Injectable } from '@nestjs/common';
import { AuthenticationUserLoader } from '../authentication/authentication-user.loader';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import {
  isStepUpPurpose,
  stepUpPurposeAllowedForRoles,
  stepUpPurposePolicy,
  stepUpPurposes,
  type StepUpPurpose,
} from './step-up-purposes';

/**
 * W2.48 (`BA-security-04`): a marker may only be minted for a registered purpose **and** only by a
 * subject that could perform the action the purpose belongs to. Both checks run before the
 * challenge exists, so a session that cannot perform an action cannot pre-mint its proof.
 */
export class StepUpPurposeError extends Error {
  constructor(readonly code: 'STEP_UP_PURPOSE_UNKNOWN' | 'STEP_UP_PURPOSE_FORBIDDEN') {
    super(code);
    this.name = 'StepUpPurposeError';
  }
}

@Injectable()
export class StepUpPurposeService {
  constructor(private readonly userLoader: AuthenticationUserLoader) {}

  /**
   * @param requested what the client sent (`undefined` means the generic confirmation)
   * @returns the registered purpose the caller is allowed to use
   * @throws StepUpPurposeError `STEP_UP_PURPOSE_UNKNOWN` for anything outside the registry,
   *         `STEP_UP_PURPOSE_FORBIDDEN` when the caller lacks the action's role
   */
  async resolveForSubject(subjectId: string, requested: string | undefined): Promise<StepUpPurpose> {
    const purpose = (requested ?? stepUpPurposes.identity).trim();
    if (!isStepUpPurpose(purpose)) throw new StepUpPurposeError('STEP_UP_PURPOSE_UNKNOWN');
    if (stepUpPurposeAllowedForRoles(purpose, [])) return purpose;
    const subject = await this.userLoader.findById(subjectId);
    if (subject === null || !subject.isActive) throw new StepUpPurposeError('STEP_UP_PURPOSE_FORBIDDEN');
    if (!stepUpPurposeAllowedForRoles(purpose, subject.roleKeys)) {
      throw new StepUpPurposeError('STEP_UP_PURPOSE_FORBIDDEN');
    }
    if (
      stepUpPurposePolicy[purpose].requiresLocalSuperAdmin === true &&
      (!subject.isLocalOnly || !subject.roleKeys.includes(authorizationRoleKeys.superAdmin))
    ) {
      throw new StepUpPurposeError('STEP_UP_PURPOSE_FORBIDDEN');
    }
    return purpose;
  }
}
