jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('../authentication/security/mfa.service', () => ({ MfaService: class MfaService {} }));
jest.mock('../security/identity-passkey.service', () => ({
  IdentityPasskeyService: class IdentityPasskeyService {},
}));

import { ServiceUnavailableException } from '@nestjs/common';
import { AccountSecurityError } from '../authentication/security/account-security.error';
import type { PrivacyActor } from './privacy-actor';
import { IdentityPasskeyService } from '../security/identity-passkey.service';
import { PrivacyIdentityConfirmer } from './privacy-identity-confirmer';
import { PrivacyError } from './privacy.error';

const now = new Date('2028-01-14T12:00:00.000Z');
const sessionId = 'session-1';
const actor = { principal: { subjectId: 'u-1' }, requestId: null, sessionId } as unknown as PrivacyActor;

type SessionRow = {
  readonly userId: string;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
  readonly provider: string;
  readonly federatedAssurance: string | null;
};

type Options = {
  readonly verifyError?: Error | null;
  readonly mfaEnabled?: boolean;
  readonly passkeyConfirmed?: boolean;
  readonly session?: SessionRow | null;
  /** How many passkeys the account holds (only consulted for local accounts). */
  readonly passkeyCredentials?: number;
  readonly passkeyCountFails?: boolean;
};

function minutesAgo(minutes: number): Date {
  return new Date(now.getTime() - minutes * 60 * 1000);
}

function freshSession(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    userId: 'u-1',
    createdAt: minutesAgo(2),
    revokedAt: null,
    provider: 'entra',
    federatedAssurance: 'mfa',
    ...overrides,
  };
}

function confirmer(options: Options = {}) {
  const prisma = {
    user: {
      findUnique: jest.fn(async () => ({
        id: 'u-1',
        email: 'a@b.ba',
        localPasswordHash: 'x',
        entraObjectId: null,
        userRoles: [],
      })),
    },
    // W3.50 (`BA-privacy-07`): the fallback now reads the session's provenance.
    userSession: { findUnique: jest.fn(async () => options.session ?? null) },
    userPasskeyCredential: {
      count: jest.fn(async () => {
        if (options.passkeyCountFails) throw new Error('db down');
        return options.passkeyCredentials ?? 0;
      }),
    },
  };
  const mfa = {
    isEnabled: jest.fn(async () => options.mfaEnabled ?? true),
    verify: jest.fn(async () => {
      if (options.verifyError) throw options.verifyError;
      return 'totp';
    }),
  };
  const identityPasskey = {
    consumeFreshConfirmation: jest.fn(async () => options.passkeyConfirmed ?? false),
  } as unknown as IdentityPasskeyService;
  return {
    prisma,
    instance: new PrivacyIdentityConfirmer(prisma as never, mfa as never, identityPasskey),
  };
}

async function rejection(promise: Promise<unknown>): Promise<PrivacyError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PrivacyError) return error;
    throw error;
  }
  throw new Error('expected the confirmation to be refused');
}

describe('PrivacyIdentityConfirmer', () => {
  it('accepts a valid code', async () => {
    await expect(confirmer().instance.confirm(actor, '123456', now)).resolves.toBe('mfa');
  });

  it('asks for a code when none was sent', async () => {
    await expect(confirmer().instance.confirm(actor, ' ', now)).rejects.toMatchObject({
      code: 'IDENTITY_CONFIRMATION_REQUIRED',
      details: { method: 'mfa' },
    });
  });

  it('reports a wrong or reused code as confirmation failed', async () => {
    const result = confirmer({ verifyError: new AccountSecurityError('MFA_INVALID_CODE') }).instance.confirm(
      actor,
      '000000',
      now,
    );
    await expect(result).rejects.toBeInstanceOf(PrivacyError);
    await expect(result).rejects.toMatchObject({ code: 'IDENTITY_CONFIRMATION_FAILED' });
  });

  it('does not disguise a server-side MFA problem as a wrong code', async () => {
    const result = confirmer({ verifyError: new AccountSecurityError('MFA_UNAVAILABLE') }).instance.confirm(
      actor,
      '123456',
      now,
    );
    await expect(result).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('accepts a fresh passkey step-up before anything else is read', async () => {
    const { instance, prisma } = confirmer({ passkeyConfirmed: true, mfaEnabled: false });
    await expect(instance.confirm(actor, undefined, now)).resolves.toBe('passkey');
    expect(prisma.userSession.findUnique).not.toHaveBeenCalled();
  });

  describe('the fresh-session fallback (W3.50, BA-privacy-07)', () => {
    it('accepts a federated session that proves a second factor', async () => {
      const { instance } = confirmer({ mfaEnabled: false, session: freshSession() });
      await expect(instance.confirm(actor, undefined, now)).resolves.toBe('federated_mfa');
    });

    it('refuses a fresh local session: a young password login is not a factor', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        session: freshSession({ provider: 'local', federatedAssurance: null }),
      });
      const error = await rejection(instance.confirm(actor, undefined, now));
      expect(error.code).toBe('IDENTITY_CONFIRMATION_REQUIRED');
      expect(error.details).toEqual({ method: 'enrollment_required' });
    });

    it('offers the dialog instead when the local account holds a passkey', async () => {
      // The dialog is the only surface that can perform a passkey step-up.
      const { instance } = confirmer({
        mfaEnabled: false,
        passkeyCredentials: 1,
        session: freshSession({ provider: 'local', federatedAssurance: null }),
      });
      expect((await rejection(instance.confirm(actor, undefined, now))).details).toEqual({
        method: 'mfa',
      });
    });

    it('does not turn an unreadable passkey count into a dead end', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        passkeyCountFails: true,
        session: freshSession({ provider: 'local', federatedAssurance: null }),
      });
      expect((await rejection(instance.confirm(actor, undefined, now))).details).toEqual({
        method: 'mfa',
      });
    });

    it('refuses a legacy session the same way, because it proves nothing', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        session: freshSession({ provider: 'legacy', federatedAssurance: null }),
      });
      const error = await rejection(instance.confirm(actor, undefined, now));
      expect(error.details).toEqual({ method: 'enrollment_required' });
    });

    it('refuses a federated session whose token never proved MFA', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        session: freshSession({ federatedAssurance: 'none' }),
      });
      const error = await rejection(instance.confirm(actor, undefined, now));
      expect(error.code).toBe('IDENTITY_CONFIRMATION_REQUIRED');
      expect(error.details).toEqual({ method: 'federated_mfa' });
    });

    it('refuses a session written before the column existed (unknown is not proof)', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        session: freshSession({ federatedAssurance: null }),
      });
      const error = await rejection(instance.confirm(actor, undefined, now));
      expect(error.details).toEqual({ method: 'federated_mfa' });
    });

    it('refuses a proven sign-in that is simply too old', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        session: freshSession({ createdAt: minutesAgo(16) }),
      });
      const error = await rejection(instance.confirm(actor, undefined, now));
      expect(error.code).toBe('IDENTITY_CONFIRMATION_REQUIRED');
      expect(error.details).toEqual({ method: 'fresh_session' });
    });

    it('accepts the last second inside the 15-minute window', async () => {
      const { instance } = confirmer({
        mfaEnabled: false,
        session: freshSession({ createdAt: minutesAgo(14) }),
      });
      await expect(instance.confirm(actor, undefined, now)).resolves.toBe('federated_mfa');
    });

    it('refuses a revoked session and another account\'s session', async () => {
      const revoked = confirmer({
        mfaEnabled: false,
        session: freshSession({ revokedAt: minutesAgo(1) }),
      });
      expect((await rejection(revoked.instance.confirm(actor, undefined, now))).details).toEqual({
        method: 'fresh_session',
      });
      const foreign = confirmer({ mfaEnabled: false, session: freshSession({ userId: 'u-2' }) });
      expect((await rejection(foreign.instance.confirm(actor, undefined, now))).details).toEqual({
        method: 'fresh_session',
      });
    });

    it('refuses a caller with no session at all', async () => {
      const { instance } = confirmer({ mfaEnabled: false });
      const error = await rejection(instance.confirm({ ...actor, sessionId: null }, undefined, now));
      expect(error.details).toEqual({ method: 'fresh_session' });
    });
  });
});
