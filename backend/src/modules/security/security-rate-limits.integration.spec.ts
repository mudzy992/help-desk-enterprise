import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { TransactionalOutboxService } from '../../common/outbox/transactional-outbox.service';
import { PrivilegedAuditService } from '../../common/privileged-audit/privileged-audit.service';
import { AuthenticationUserLoader } from '../authentication/authentication-user.loader';
import {
  defaultSecurityRateLimitConfig,
  type SecurityRateLimitConfig,
} from '../authentication/security/security-rate-limit-config';
import { SecurityRateLimitConfigLoader } from '../authentication/security/security-rate-limit-config.loader';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import { applicationSettings } from '../settings/definitions/application-settings';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import { settingKeys } from '../settings/setting-keys';
import { SettingsService } from '../settings/settings.service';
import { SecurityRateLimitsService } from './security-rate-limits.service';
import { StepUpPolicyService } from './step-up-policy.service';

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

/*
  W2.53 (`BA-security-09`): the no-MFA branch of the step-up policy, against real PostgreSQL.

  The audit sentence is that this branch had no test at all: `isEnabled` returning `false`
  was only ever exercised with doubles, so nothing proved that the refusal happens **before**
  the settings batch and before the audit entry — i.e. that a SuperAdmin without any enrolled
  factor cannot retune (weaken) the login limits, and that a refused attempt leaves no trace
  that looks like a change.

  These two cases are the branch, one per outcome:
    1. no passkey marker, no TOTP factor -> `401 IDENTITY_CONFIRMATION_REQUIRED` (`method: totp`),
       `verify` never called, no `AppSetting` row, no audit entry;
    2. same caller with a TOTP code       -> the batch is committed, read back from the database,
       and exactly one durable audit entry carries the new values.

  The passkey marker half of the same boundary (purpose/role epoch, verify-consume race) is in
  `step-up-marker-race.integration.spec.ts`; this spec deliberately passes `sessionId: null`
  so the marker is not consulted and the MFA branch is the only thing under test.
*/
describeIfDatabase('rate-limit retuning step-up gate (integration)', () => {
  const stamp = `${process.pid}-${Date.now()}`;

  let prisma: PrismaClient;
  let settings: SettingsService;
  let actorUserId = '';
  let createdRoleId: string | null = null;

  /** In bounds, far from the defaults, so every assertion is a real change. */
  const tuned: SecurityRateLimitConfig = {
    ...defaultSecurityRateLimitConfig,
    ipMaxFailures: 77,
    ipWindowSeconds: 120,
    accountDelayStartsAfterFailures: 4,
    otherMaxFailures: 9,
  };

  const settingKeysUnderTest = [
    settingKeys.privateSecurityRateLimitsIpMaxFailures,
    settingKeys.privateSecurityRateLimitsIpWindowSeconds,
    settingKeys.privateSecurityRateLimitsAccountDelayStartsAfterFailures,
    settingKeys.privateSecurityRateLimitsOtherMaxFailures,
  ] as const;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    let superAdmin = await prisma.role.findUnique({ where: { key: authorizationRoleKeys.superAdmin } });
    if (superAdmin === null) {
      superAdmin = await prisma.role.create({
        data: { key: authorizationRoleKeys.superAdmin, name: 'SUPER_ADMIN' },
      });
      createdRoleId = superAdmin.id;
    }
    const actor = await prisma.user.create({
      data: {
        email: `rate-limits-actor-${stamp}@example.invalid`,
        displayName: 'Rate limit retuning actor',
        localPasswordHash: 'x',
        isLocalOnly: true,
        isActive: true,
        userRoles: { create: { roleId: superAdmin.id } },
      },
    });
    actorUserId = actor.id;
    settings = new SettingsService(
      createSettingsRegistry(applicationSettings),
      prisma as never,
    );
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { entityId: actorUserId } }).catch(() => undefined);
    await prisma.appSetting.deleteMany({ where: { key: { in: [...settingKeysUnderTest] } } }).catch(() => undefined);
    await prisma.user.delete({ where: { id: actorUserId } }).catch(() => undefined);
    if (createdRoleId !== null) {
      await prisma.role.delete({ where: { id: createdRoleId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // Each case reads its own audit entry: the actor id is shared.
    await prisma.auditLog.deleteMany({ where: { entityId: actorUserId } });
    // And each case starts from "no stored override", so the settings half is unambiguous.
    await prisma.appSetting.deleteMany({ where: { key: { in: [...settingKeysUnderTest] } } });
  });

  function service(mfa: { isEnabled: () => Promise<boolean>; verify: () => Promise<'totp'> }) {
    const loader = new SecurityRateLimitConfigLoader(settings);
    const policy = new StepUpPolicyService(
      mfa as never,
      // Never consulted: the caller passes `sessionId: null`.
      {} as never,
      new AuthenticationUserLoader(prisma as never),
    );
    const privilegedAudit = new PrivilegedAuditService(
      prisma as never,
      new TransactionalOutboxService(prisma as never),
    );
    return { instance: new SecurityRateLimitsService(settings, loader, policy as never, privilegedAudit), loader };
  }

  it('refuses a SuperAdmin with no enrolled factor before any settings write', async () => {
    const verify = jest.fn(async (): Promise<'totp'> => 'totp');
    const { instance } = service({ isEnabled: async () => false, verify });

    await expect(
      instance.update({ subjectId: actorUserId, sessionId: null }, { config: tuned, reason: 'W2.53 no-factor' }),
    ).rejects.toMatchObject({
      response: { code: 'IDENTITY_CONFIRMATION_REQUIRED', method: 'totp' },
    });

    // The refusal is the whole outcome: no code was spent, nothing was written.
    expect(verify).not.toHaveBeenCalled();
    expect(await prisma.appSetting.count({ where: { key: { in: [...settingKeysUnderTest] } } })).toBe(0);
    expect(
      await prisma.auditLog.count({ where: { entityId: actorUserId, action: auditLogActions.authRateLimitsChanged } }),
    ).toBe(0);
    // ... and the stored configuration still resolves to the defaults.
    await expect(instance.current()).resolves.toMatchObject({
      config: { ipMaxFailures: defaultSecurityRateLimitConfig.ipMaxFailures },
    });
  });

  it('commits the batch and exactly one audit entry after a TOTP confirmation', async () => {
    const verify = jest.fn(async (): Promise<'totp'> => 'totp');
    const { instance, loader } = service({ isEnabled: async () => true, verify });

    const result = await instance.update(
      { subjectId: actorUserId, sessionId: null },
      { config: tuned, reason: 'W2.53 tuned by the W2.53 suite', code: '123456' },
    );

    // The caller sees what the database now holds, not what it sent.
    expect(verify).toHaveBeenCalledTimes(1);
    await expect(loader.load()).resolves.toMatchObject({
      ipMaxFailures: 77,
      ipWindowSeconds: 120,
      accountDelayStartsAfterFailures: 4,
      otherMaxFailures: 9,
    });
    expect(result.config).toMatchObject({ ipMaxFailures: 77, otherMaxFailures: 9 });
    expect(await prisma.appSetting.count({ where: { key: { in: [...settingKeysUnderTest] } } })).toBe(
      settingKeysUnderTest.length,
    );

    const entries = await prisma.auditLog.findMany({
      where: { entityId: actorUserId, action: auditLogActions.authRateLimitsChanged },
      select: { metadata: true, actorUserId: true },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.actorUserId).toBe(actorUserId);
    expect(entries[0]?.metadata).toMatchObject({
      ipMaxFailures: 77,
      ipWindowSeconds: 120,
      accountDelayStartsAfterFailures: 4,
      otherMaxFailures: 9,
    });
  });
});
