import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import {
  AUTHENTICATED_PRINCIPAL_REQUEST_KEY,
  PRINCIPAL_CONTEXT_REQUEST_KEY,
  SESSION_ID_REQUEST_KEY,
} from '../authentication/authenticated-request';
import { SecurityIdentityController, defaultIdentityPurpose } from './security-identity.controller';
import { PasskeyIdentityError } from './identity-passkey.service';
import { StepUpPurposeService } from './step-up-purpose.service';

/*
  W2.48 (`BA-security-04`). The routes used to accept any `purpose` string and leave a marker for
  it. These cases pin the new boundary: the purpose must come from the server registry, a
  privileged purpose needs the action's role, and a refused request never reaches the ceremony.
 */
function world(roleKeys: string[]) {
  const start = jest.fn(async () => ({ options: { challenge: 'c-1' } }));
  const verify = jest.fn(async () => undefined);
  const findById = jest.fn(async () => ({ id: 'user-1', isActive: true, roleKeys }));
  const controller = new SecurityIdentityController(
    { start, verify } as never,
    new StepUpPurposeService({ findById } as never),
  );
  const request = {
    ip: '203.0.113.7',
    headers: { 'user-agent': 'jest' },
    [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: { subjectId: 'user-1' },
    [PRINCIPAL_CONTEXT_REQUEST_KEY]: { subjectId: 'user-1' },
    [SESSION_ID_REQUEST_KEY]: 'sid-1',
  };
  return { controller, start, verify, request };
}

describe('SecurityIdentityController — purpose gate (W2.48)', () => {
  it('issues the ceremony for a registered purpose the caller may use', async () => {
    const { controller, start, request } = world(['SUPER_ADMIN']);
    await expect(
      controller.start(request as never, { purpose: 'bulk-password-reset' }),
    ).resolves.toEqual({ options: { challenge: 'c-1' } });
    expect(start).toHaveBeenCalledWith('sid-1', 'user-1', 'bulk-password-reset');
  });

  it('defaults to the generic identity confirmation', async () => {
    const { controller, start, request } = world(['ADMIN']);
    await controller.start(request as never, {});
    expect(start).toHaveBeenCalledWith('sid-1', 'user-1', defaultIdentityPurpose);
    expect(defaultIdentityPurpose).toBe('identity-confirmation');
  });

  it('rejects an unknown purpose with 400 before the ceremony starts', async () => {
    const { controller, start, verify, request } = world(['SUPER_ADMIN']);
    await expect(
      controller.start(request as never, { purpose: 'whatever-i-like' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.start(request as never, { purpose: 'whatever-i-like' }),
    ).rejects.toMatchObject({ response: { code: 'STEP_UP_PURPOSE_UNKNOWN' } });
    await expect(
      controller.verify(request as never, { purpose: 'whatever-i-like', assertion: {} }),
    ).rejects.toMatchObject({ response: { code: 'STEP_UP_PURPOSE_UNKNOWN' } });
    expect(start).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('rejects a privileged purpose for a subject without the action role with 403', async () => {
    const { controller, start, verify, request } = world(['ADMIN']);
    await expect(
      controller.start(request as never, { purpose: 'rate-limits-change' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.verify(request as never, { purpose: 'bulk-password-reset', assertion: {} }),
    ).rejects.toMatchObject({ response: { code: 'STEP_UP_PURPOSE_FORBIDDEN' } });
    expect(start).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('still refuses a caller without a session', async () => {
    const { controller, request } = world(['SUPER_ADMIN']);
    const withoutSession = { ...request, [SESSION_ID_REQUEST_KEY]: null };
    await expect(
      controller.start(withoutSession as never, { purpose: 'identity-confirmation' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  /*
    W2.65 (`BA-security-10`): a spent ceremony budget is 429 with its own code.
    Mapping it to 401 would tell the client the session is gone and send the user
    back through sign-in instead of letting the window drain.
  */
  it('answers a spent step-up budget with 429, not 401', async () => {
    const { controller, start, verify, request } = world(['ADMIN']);
    start.mockRejectedValueOnce(new PasskeyIdentityError('STEP_UP_RATE_LIMITED'));
    verify.mockRejectedValueOnce(new PasskeyIdentityError('STEP_UP_RATE_LIMITED'));

    await expect(controller.start(request as never, {})).rejects.toMatchObject({
      status: 429,
      response: { code: 'STEP_UP_RATE_LIMITED' },
    });
    await expect(
      controller.verify(request as never, { assertion: { id: 'cred-0' } }),
    ).rejects.toMatchObject({ status: 429, response: { code: 'STEP_UP_RATE_LIMITED' } });
  });
});
