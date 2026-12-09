/**
 * W3.50 (`BA-privacy-07`): the identity fallback against a real PostgreSQL.
 * Runs only when PRIVACY_IT_DATABASE_URL points at a migrated, disposable
 * database.
 *
 * A fake Prisma cannot prove the two things this package is about:
 *  - the new `UserSession.federatedAssurance` column survives the round trip
 *    through `SessionRegistryService.create`, i.e. a real sign-in writes it and
 *    the confirmer reads the same value back;
 *  - the decision is made from the stored row — a session written *before* the
 *    column existed (null) is refused, which is the deploy-day state of every
 *    SSO session already open.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { SessionRegistryService } from '../authentication/security/session-registry.service';
import { PrivacyIdentityConfirmer } from './privacy-identity-confirmer';
import { PrivacyError } from './privacy.error';

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const minute = 60_000;

describeIfDatabase('privacy identity confirmation (integration)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let confirmer: PrivacyIdentityConfirmer;
  let registry: SessionRegistryService;
  const stamp = Date.now();
  let userId: string;

  const policy = {
    sessionsMaxPerUser: 10,
    sessionsNewDeviceAlert: false,
  } as never;

  const signIn = (provider: 'local' | 'entra' | 'legacy', federatedAssurance?: 'mfa' | 'none') =>
    registry.create({
      userId,
      provider,
      mfaMethod: null,
      federatedAssurance,
      context: { ipAddress: '10.0.0.1', userAgent: 'integration' },
      policy,
      isAdmin: false,
      rememberMe: false,
    });

  const confirm = (sessionId: string) =>
    confirmer.confirm(
      { principal: { subjectId: userId }, requestId: null, sessionId } as never,
      undefined,
      new Date(),
    );

  const refusal = async (sessionId: string): Promise<PrivacyError> => {
    try {
      await confirm(sessionId);
    } catch (error) {
      if (error instanceof PrivacyError) return error;
      throw error;
    }
    throw new Error('expected the confirmation to be refused');
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    // The account has no TOTP and no passkey: the fallback is the only route.
    const user = await prisma.user.create({
      data: { email: `w350${stamp}@x.ba`, displayName: 'W3.50 subject' },
    });
    userId = user.id;
    registry = new SessionRegistryService(
      prisma as never,
      { revoke: jest.fn(async () => undefined) } as never,
      { notify: jest.fn(async () => undefined) } as never,
    );
    confirmer = new PrivacyIdentityConfirmer(
      prisma as never,
      { isEnabled: jest.fn(async () => false) } as never,
      { consumeFreshConfirmation: jest.fn(async () => false) } as never,
    );
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('accepts an SSO session the token bound to a second factor', async () => {
    const session = await signIn('entra', 'mfa');
    await expect(confirm(session.id)).resolves.toBe('federated_mfa');
    const row = await prisma.userSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.federatedAssurance).toBe('mfa');
    expect(row.provider).toBe('entra');
  });

  it('refuses a fresh SSO session that never proved MFA', async () => {
    const session = await signIn('entra', 'none');
    expect((await refusal(session.id)).details).toEqual({ method: 'federated_mfa' });
  });

  it('refuses a fresh password-only local session — the old behaviour, now closed', async () => {
    const session = await signIn('local');
    const row = await prisma.userSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.federatedAssurance).toBeNull();
    expect((await refusal(session.id)).details).toEqual({ method: 'enrollment_required' });
  });

  it('keeps the dialog open for a local account that holds a passkey', async () => {
    const registered = await prisma.user.create({
      data: { email: `w350pk${stamp}@x.ba`, displayName: 'Passkey subject' },
    });
    await prisma.userPasskeyCredential.create({
      data: {
        userId: registered.id,
        credentialId: `cred-${stamp}`,
        publicKey: 'pk',
      },
    });
    const session = await registry.create({
      userId: registered.id,
      provider: 'local',
      mfaMethod: null,
      context: { ipAddress: '10.0.0.1', userAgent: 'integration' },
      policy,
      isAdmin: false,
      rememberMe: false,
    });
    await expect(
      confirmer.confirm(
        { principal: { subjectId: registered.id }, requestId: null, sessionId: session.id } as never,
        undefined,
        new Date(),
      ),
    ).rejects.toMatchObject({ details: { method: 'mfa' } });
  });

  it('refuses an SSO row written before the column existed', async () => {
    const session = await signIn('entra');
    expect((await refusal(session.id)).details).toEqual({ method: 'federated_mfa' });
  });

  it('refuses a proven sign-in past the 15-minute window, and one that was revoked', async () => {
    const old = await signIn('entra', 'mfa');
    await prisma.userSession.update({
      where: { id: old.id },
      data: { createdAt: new Date(Date.now() - 16 * minute) },
    });
    expect((await refusal(old.id)).details).toEqual({ method: 'fresh_session' });

    const revoked = await signIn('entra', 'mfa');
    await prisma.userSession.update({
      where: { id: revoked.id },
      data: { revokedAt: new Date(), revokedReason: 'sign_out' },
    });
    expect((await refusal(revoked.id)).details).toEqual({ method: 'fresh_session' });
  });
});
