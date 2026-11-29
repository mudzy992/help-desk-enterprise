import { hashLocalPassword } from '../authentication/hash-local-password';
import {
  isReservedNoEmailAddress,
  issueTemporaryPasswordForUser,
} from './issue-temporary-password-for-user';

jest.mock('../authentication/hash-local-password', () => ({
  hashLocalPassword: jest.fn().mockResolvedValue('$2b$04$issued-hash'),
}));

jest.mock('./record-user-change', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordUserChange: jest.fn(
      createAuditWriterDouble(
        'recordUserChange',
        jest.requireActual('./record-user-change').recordUserChange,
      ).run,
    ),
  };
});

jest.mock('./send-temporary-password-email', () => ({
  sendTemporaryPasswordEmail: jest.fn().mockResolvedValue(false),
}));

import { sendTemporaryPasswordEmail } from './send-temporary-password-email';
import { recordUserChange } from './record-user-change';

describe('issueTemporaryPasswordForUser', () => {
  it('invalidates the principal only after the password transaction commits', async () => {
    let committed = false;
    const transaction = { user: { update: jest.fn().mockResolvedValue({}) } };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) => {
        const result = await callback(transaction);
        committed = true;
        return result;
      }),
    };
    const invalidatePrincipal = jest.fn(async () => {
      expect(committed).toBe(true);
    });

    await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
      invalidatePrincipal,
    });

    expect(invalidatePrincipal).toHaveBeenCalledTimes(1);
    expect(invalidatePrincipal).toHaveBeenCalledWith('user-1');
  });

  it('always persists a non-null localPasswordHash and mustChangePassword', async () => {
    const update = jest.fn().mockResolvedValue({});
    const transaction = { user: { update } };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    const issued = await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
    });
    expect(hashLocalPassword).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        localPasswordHash: '$2b$04$issued-hash',
        mustChangePassword: true,
        isLocalOnly: true,
      },
    });
    expect(issued.temporaryPasswordDelivery).toBe('ui');
    expect(issued.temporaryPassword).toEqual(expect.any(String));
    expect(sendTemporaryPasswordEmail).toHaveBeenCalled();
  });

  it('rolls back a password reset when the audit insert fails', async () => {
    jest.mocked(sendTemporaryPasswordEmail).mockClear();
    const auditFailure = new Error('audit insert failed');
    let persisted = {
      localPasswordHash: 'old-hash',
      mustChangePassword: false,
      isLocalOnly: true,
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) => {
        let staged = { ...persisted };
        const transaction = {
          user: {
            update: jest.fn(async ({ data }: { data: Partial<typeof persisted> }) => {
              staged = { ...staged, ...data };
              return staged;
            }),
          },
        };
        const result = await callback(transaction);
        persisted = staged;
        return result;
      }),
    };
    jest.mocked(recordUserChange).mockRejectedValueOnce(auditFailure);

    await expect(
      issueTemporaryPasswordForUser({
        prisma: prisma as never,
        settingsService: {} as never,
        mailTransport: { send: jest.fn() } as never,
        userId: 'user-1',
        email: 'user@example.com',
        displayName: 'Test User',
        audit: {
          action: 'user.password_reset',
          actorUserId: 'admin-1',
          requestId: 'req-failed',
          metadata: { reason: 'admin_reset', mustChangePassword: true },
        },
      }),
    ).rejects.toBe(auditFailure);
    expect(persisted).toEqual({
      localPasswordHash: 'old-hash',
      mustChangePassword: false,
      isLocalOnly: true,
    });
    expect(sendTemporaryPasswordEmail).not.toHaveBeenCalled();
  });

  it('writes successful reset audit metadata in the same password transaction without a secret', async () => {
    const transaction = { user: { update: jest.fn().mockResolvedValue({}) } };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-1',
      email: 'user@example.com',
      displayName: 'Test User',
      audit: {
        action: 'user.password_reset',
        actorUserId: 'admin-1',
        requestId: 'req-1',
        metadata: { reason: 'admin_reset', mustChangePassword: true },
      },
    });
    expect(recordUserChange).toHaveBeenCalledWith(transaction, expect.objectContaining({
      action: 'user.password_reset',
      entityId: 'user-1',
      metadata: { reason: 'admin_reset', mustChangePassword: true },
    }));
    expect(JSON.stringify(jest.mocked(recordUserChange).mock.calls)).not.toContain('ResetPassword');
  });
});

describe('isReservedNoEmailAddress', () => {
  it('treats the default reserved domain (example.com) as UI delivery', () => {
    expect(isReservedNoEmailAddress('e2e-admin@example.com')).toBe(true);
  });

  it('is case-insensitive and honours the configured domain list', () => {
    expect(isReservedNoEmailAddress('USER@Corp.BA', 'corp.ba, other.org')).toBe(true);
    expect(isReservedNoEmailAddress('user@other.org', 'corp.ba,other.org')).toBe(true);
    expect(isReservedNoEmailAddress('user@firma.ba', 'corp.ba')).toBe(false);
  });

  it('never emails a reserved address even when SMTP delivery succeeds', async () => {
    jest.mocked(sendTemporaryPasswordEmail).mockResolvedValue(true);
    jest.mocked(sendTemporaryPasswordEmail).mockClear();
    const update = jest.fn().mockResolvedValue({});
    const transaction = { user: { update } };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    const issued = await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-2',
      email: 'e2e-superadmin@example.com',
      displayName: 'E2E Admin',
    });
    expect(sendTemporaryPasswordEmail).not.toHaveBeenCalled();
    expect(issued.temporaryPasswordDelivery).toBe('ui');
    expect(issued.temporaryPassword).toEqual(expect.any(String));
  });
});

/*
  Paket 5.4.0-d (M5): a generated temporary password is checked with the online
  Pwned Passwords service **before** it is hashed and stored. A compromised
  candidate is redrawn; a checker that keeps reporting one is a hard failure —
  nothing is written and no password is handed over.
*/
describe('issueTemporaryPasswordForUser HIBP gate', () => {
  beforeEach(() => {
    // The UI-delivery default; the tests above leave the mail mock at "sent".
    jest.mocked(sendTemporaryPasswordEmail).mockReset().mockResolvedValue(false);
  });

  function fixture() {
    const update = jest.fn().mockResolvedValue({});
    const transaction = { user: { update } };
    return {
      update,
      prisma: {
        $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) =>
          callback(transaction),
        ),
      },
    };
  }

  it('stores a candidate the checker accepted', async () => {
    const { prisma, update } = fixture();
    const check = jest.fn().mockResolvedValue('clean');

    await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      hibpChecker: { check } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
    });

    expect(check).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('redraws a compromised candidate and never hashes it', async () => {
    const { prisma, update } = fixture();
    const check = jest.fn().mockResolvedValueOnce('pwned').mockResolvedValue('clean');
    jest.mocked(hashLocalPassword).mockClear();

    const issued = await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      hibpChecker: { check } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
    });

    expect(check).toHaveBeenCalledTimes(2);
    expect(hashLocalPassword).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(issued.temporaryPassword).toBeTruthy();
  });

  it('fails without storing or returning anything when every candidate is compromised', async () => {
    const { prisma, update } = fixture();
    const check = jest.fn().mockResolvedValue('pwned');
    jest.mocked(hashLocalPassword).mockClear();

    await expect(
      issueTemporaryPasswordForUser({
        prisma: prisma as never,
        settingsService: {} as never,
        mailTransport: { send: jest.fn() } as never,
        hibpChecker: { check } as never,
        userId: 'user-1',
        email: 'user@corp.test',
        displayName: 'Test User',
      }),
    ).rejects.toMatchObject({ code: 'TEMPORARY_PASSWORD_GENERATION_FAILED' });

    expect(check.mock.calls.length).toBeGreaterThan(1);
    expect(hashLocalPassword).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('accepts the candidate when the service is unavailable (fail-open)', async () => {
    const { prisma, update } = fixture();
    const check = jest.fn().mockResolvedValue('unavailable');

    await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      hibpChecker: { check } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
    });

    expect(check).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('works without a checker at all (backwards-compatible wiring)', async () => {
    const { prisma, update } = fixture();

    const issued = await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(issued.temporaryPassword).toBeTruthy();
  });
});

/*
  Paket 5.4.0-d (M6): an admin reset records `auth.password_reset_must_change`
  exactly once, inside the same transaction as the password write, with the
  reason and the state — never a password, a hash or delivery content.
*/
describe('issueTemporaryPasswordForUser must-change audit', () => {
  function fixture() {
    const auditRows: Record<string, unknown>[] = [];
    const transaction = {
      user: { update: jest.fn(async () => ({})) },
      $executeRaw: jest.fn(async () => 1),
      auditLog: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          auditRows.push(data);
          return data;
        }),
      },
    };
    return {
      auditRows,
      prisma: {
        $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) =>
          callback(transaction),
        ),
      },
    };
  }

  it('writes one auth event next to the historical reset audit', async () => {
    const { prisma, auditRows } = fixture();
    jest.mocked(recordUserChange).mockClear();

    await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
      audit: {
        action: 'user.password_reset',
        actorUserId: 'admin-1',
        requestId: 'req-1',
        metadata: { reason: 'admin_reset', mustChangePassword: true },
        organizationalUnitId: 'ou-1',
      },
      mustChangeAudit: { reason: 'admin_reset' },
    });

    expect(recordUserChange).toHaveBeenCalledTimes(1);
    expect(auditRows).toHaveLength(1);
    const row = auditRows[0]!;
    expect(row.action).toBe('auth.password_reset_must_change');
    expect(row.entityType).toBe('user');
    expect(row.entityId).toBe('user-1');
    expect(row.actorUserId).toBe('admin-1');
    expect(row.metadata).toEqual({ reason: 'admin_reset', status: 'must_change' });
    // The chain fields (`hash`, `previousHash`, `metadataDigest`) belong to the
    // tamper-evident row; the metadata must carry the state alone.
    expect(Object.keys(row.metadata as Record<string, unknown>).sort()).toEqual([
      'reason',
      'status',
    ]);
    const serialized = JSON.stringify(row.metadata);
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('$2b$');
    expect(serialized).not.toContain('temporary');
  });

  it('writes nothing extra when the caller does not ask for it', async () => {
    const { prisma, auditRows } = fixture();

    await issueTemporaryPasswordForUser({
      prisma: prisma as never,
      settingsService: {} as never,
      mailTransport: { send: jest.fn() } as never,
      userId: 'user-1',
      email: 'user@corp.test',
      displayName: 'Test User',
    });

    expect(auditRows).toHaveLength(0);
  });
});
