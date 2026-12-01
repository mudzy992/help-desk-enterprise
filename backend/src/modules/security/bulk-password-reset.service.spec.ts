import { Logger, UnauthorizedException } from '@nestjs/common';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import { AccountSecurityError } from '../authentication/security/account-security.error';
import {
  BulkPasswordResetService,
  bulkPasswordResetStepUpPurpose,
  bulkResetBackoffMs,
  bulkResetSubjectHash,
} from './bulk-password-reset.service';
import { StepUpPolicyService } from './step-up-policy.service';

/*
  Paket 5.4.0-d (M5): the SuperAdmin bulk password reset.

  The tests pin the promises the design makes: a stricter proof of identity, the
  exact eligibility set (no SUPER_ADMIN, nothing federated, nothing deleted),
  `mustChangePassword` instead of a password write, revocation of **every**
  eligible account, honest aggregate counts, idempotency and a privacy-clean
  audit entry.

  W2.23 (`BA-security-02`): the ordering and honesty half. The durable block —
  cutoff, live session rows and the flag, one transaction per target — must be
  committed *before* the Redis accelerator runs, an accelerator outage must leave
  every target unusable and still be reported (`pendingUsers` + `PARTIAL`, never a
  silent 200), a block that cannot be committed must be rolled back whole and
  reported (`failedUsers` + `PARTIAL`), and a forced password change must never
  cost the account its second factor.
*/

type Candidate = {
  readonly id: string;
  readonly mustChangePassword: boolean;
  readonly userRoles: readonly { readonly role: { readonly key: string } }[];
};

function candidate(
  id: string,
  mustChangePassword = false,
  roleKey = 'AGENT',
): Candidate {
  return { id, mustChangePassword, userRoles: [{ role: { key: roleKey } }] };
}

/**
 * W2.51: one row of the durable manifest as a crashed worker leaves it behind. Defaults describe a
 * target claimed but not finished; every field a spec cares about can be overridden.
 */
function crashedTarget(overrides: Partial<ManifestTarget> & Pick<ManifestTarget, 'id' | 'userId' | 'subjectHash' | 'status'>): ManifestTarget {
  return {
    runId: 'runcrashed0000000000001',
    attempts: 1,
    nextAttemptAt: new Date(0),
    lastError: null,
    flagged: false,
    sessions: 0,
    acceleratorPending: false,
    acceleratorAttempts: 0,
    blockedAt: null,
    finishedAt: null,
    updatedAt: new Date(),
    ...overrides,
  };
}

type ManifestTarget = {
  id: string;
  runId: string;
  userId: string;
  subjectHash: string;
  status: string;
  attempts: number;
  nextAttemptAt: Date;
  lastError: string | null;
  flagged: boolean;
  sessions: number;
  acceleratorPending: boolean;
  acceleratorAttempts: number;
  blockedAt: Date | null;
  finishedAt: Date | null;
  updatedAt: Date;
};

type ManifestRun = {
  id: string;
  status: string;
  actorUserId: string;
  stepUpMethod: string | null;
  eligibleUsers: number;
  changedUsers: number;
  revokedSessions: number;
  failedUsers: number;
  pendingUsers: number;
  skippedUsers: number;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
};

type FlagWrite = { where: Record<string, unknown>; data: Record<string, unknown> };

/**
 * W2.50 (`BA-security-06`): the service now composes `where: { AND: [...] }` so the eligibility
 * predicate travels with the write. The fake flattens that back into one object, which keeps the
 * model of `mustChangePassword` exactly as strict as before.
 */
function flattenWhere(where: Record<string, unknown> | undefined): Record<string, unknown> {
  if (where === undefined) return {};
  if (Array.isArray(where.AND)) {
    return Object.assign({}, ...where.AND.map((part) => flattenWhere(part as Record<string, unknown>)));
  }
  return where;
}
type SessionWrite = { where: Record<string, unknown>; data: Record<string, unknown> };

describe('BulkPasswordResetService', () => {
  const consumeFreshConfirmation = jest.fn();
  const mfaIsEnabled = jest.fn();
  const mfaVerify = jest.fn();
  const findById = jest.fn();
  const revokeAll = jest.fn();
  const invalidateUsers = jest.fn();
  const findMany = jest.fn();
  const updateMany = jest.fn();
  const userSessionUpdateMany = jest.fn();
  const factorDelete = jest.fn();
  const auditRows: Record<string, unknown>[] = [];

  const auditClient = {
    $executeRaw: jest.fn(async () => 1),
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        auditRows.push(data);
        return data;
      }),
    },
  };

  /*
    W2.51 (`BA-security-07`): the durable operation manifest. The fake is a small in-memory table
    pair with the same observable behaviour as PostgreSQL for the statements the service issues —
    a claim is a conditional `updateMany` that only wins for a row that still matches, and the
    counters are derived from the rows, never accumulated. That is what lets the specs below prove
    "a restart continues the work" instead of "the call went through once".
  */
  const manifestRuns: ManifestRun[] = [];
  const manifestTargets: ManifestTarget[] = [];
  let manifestSequence = 0;

  function manifestId(prefix: string): string {
    manifestSequence += 1;
    return `${prefix}${String(manifestSequence).padStart(22, '0')}`;
  }

  function applyTargetData(target: ManifestTarget, data: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(data)) {
      if (key === 'attempts' || key === 'acceleratorAttempts') {
        const increment = (value as { readonly increment: number }).increment;
        target[key] = target[key] + increment;
        continue;
      }
      (target as unknown as Record<string, unknown>)[key] = value;
    }
    target.updatedAt = new Date();
  }

  function matchesTarget(target: ManifestTarget, where: Record<string, unknown>): boolean {
    if (typeof where.id === 'string' && target.id !== where.id) return false;
    if (typeof where.runId === 'string' && target.runId !== where.runId) return false;
    if (where.acceleratorPending !== undefined && target.acceleratorPending !== where.acceleratorPending) {
      return false;
    }
    if (typeof where.status === 'string' && target.status !== where.status) return false;
    const status = where.status as { readonly in?: readonly string[] } | undefined;
    if (status !== undefined && typeof status === 'object' && !status.in?.includes(target.status)) {
      return false;
    }
    const nextAttemptAt = where.nextAttemptAt as { readonly lte?: Date } | undefined;
    if (nextAttemptAt?.lte !== undefined && target.nextAttemptAt.getTime() > nextAttemptAt.lte.getTime()) {
      return false;
    }
    return true;
  }

  const bulkPasswordResetTarget = {
    createMany: jest.fn(async ({ data }: { data: readonly Record<string, unknown>[] }) => {
      for (const row of data) {
        manifestTargets.push({
          id: manifestId('target'),
          runId: String(row.runId),
          userId: String(row.userId),
          subjectHash: String(row.subjectHash),
          status: String(row.status),
          attempts: 0,
          // Due immediately: a freshly committed manifest is work to do, not work to wait for.
          nextAttemptAt: new Date(0),
          lastError: null,
          flagged: false,
          sessions: 0,
          acceleratorPending: false,
          acceleratorAttempts: 0,
          blockedAt: null,
          finishedAt: null,
          updatedAt: new Date(),
        });
      }
      return { count: data.length };
    }),
    findMany: jest.fn(
      async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
        const rows = manifestTargets.filter((target) => matchesTarget(target, where));
        return (take === undefined ? rows : rows.slice(0, take)).map((target) => ({ ...target }));
      },
    ),
    // W2.66 (`BA-security-11`): the failure event carries the run's backlog, so the
    // double has to answer the same predicate the service counts with.
    count: jest.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        manifestTargets.filter((target) => matchesTarget(target, where)).length,
    ),
    update: jest.fn(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const target = manifestTargets.find((row) => row.id === where.id);
        if (target === undefined) throw new Error('MANIFEST_TARGET_NOT_FOUND');
        applyTargetData(target, data);
        return { ...target };
      },
    ),
    // The claim: only rows that still match are taken, which is exactly what makes two workers
    // unable to process one target.
    updateMany: jest.fn(
      async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = manifestTargets.filter((target) => matchesTarget(target, where));
        for (const row of rows) applyTargetData(row, data);
        return { count: rows.length };
      },
    ),
  };

  const bulkPasswordResetRun = {
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const run: ManifestRun = {
        id: manifestId('run'),
        status: String(data.status),
        actorUserId: String(data.actorUserId),
        stepUpMethod: (data.stepUpMethod as string | null | undefined) ?? null,
        eligibleUsers: Number(data.eligibleUsers ?? 0),
        changedUsers: 0,
        revokedSessions: 0,
        failedUsers: 0,
        pendingUsers: 0,
        skippedUsers: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        completedAt: null,
      };
      manifestRuns.push(run);
      return { ...run };
    }),
    findUnique: jest.fn(
      async ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) => {
        const run = manifestRuns.find((row) => row.id === where.id);
        if (run === undefined) return null;
        if (select?.targets === undefined) return { ...run };
        // The read side embeds the per-target state, ordered by the PII-free handle.
        return {
          ...run,
          targets: manifestTargets
            .filter((target) => target.runId === run.id)
            .sort((left, right) => left.subjectHash.localeCompare(right.subjectHash))
            .map((target) => ({
              subjectHash: target.subjectHash,
              status: target.status,
              attempts: target.attempts,
              lastError: target.lastError,
            })),
        };
      },
    ),
    update: jest.fn(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const run = manifestRuns.find((row) => row.id === where.id);
        if (run === undefined) throw new Error('MANIFEST_RUN_NOT_FOUND');
        Object.assign(run, data);
        run.updatedAt = new Date();
        return { ...run };
      },
    ),
    findMany: jest.fn(
      async (args: { where?: Record<string, unknown>; take?: number } = {}) => {
        let rows = [...manifestRuns];
        if (typeof args.where?.status === 'string') {
          rows = rows.filter((row) => row.status === args.where!.status);
        }
        const updatedAt = args.where?.updatedAt as { readonly lte?: Date } | undefined;
        if (updatedAt?.lte !== undefined) {
          rows = rows.filter((row) => row.updatedAt.getTime() <= updatedAt.lte!.getTime());
        }
        return (args.take === undefined ? rows : rows.slice(0, args.take)).map((row) => ({ ...row }));
      },
    ),
  };

  /**
   * The transaction client the service must use for the durable half. Every model
   * the block touches is here, and so is the factor deletion it must never call.
   */
  /*
    W2.50: the block locks the row (`FOR UPDATE`) and re-reads eligibility inside the transaction.
    `eligibilityAfterListing` models a target that changed role/identity between the list and the
    block; `setCandidates` resets it to "everybody still eligible".
  */
  const refusedAfterListing = new Set<string>();
  const queryRaw = jest.fn(async () => [{ id: 'locked' }]);
  const userFindFirst = jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
    const flat = flattenWhere(where);
    const id = String(flat.id);
    return refusedAfterListing.has(id) ? null : { id, mustChangePassword: flagState.get(id) ?? false };
  });

  const transactionClient = {
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: queryRaw,
    bulkPasswordResetRun,
    bulkPasswordResetTarget,
    user: { updateMany, findFirst: userFindFirst },
    userSession: { updateMany: userSessionUpdateMany },
    userMfa: { deleteMany: factorDelete },
    userMfaRecoveryCode: { deleteMany: factorDelete },
    userPasskeyCredential: { deleteMany: factorDelete },
    auditLog: auditClient.auditLog,
  };

  /** Ids whose transaction must throw, to model a database fault on one target. */
  let failingTargets = new Set<string>();

  const prisma = {
    user: { findMany, updateMany },
    bulkPasswordResetRun,
    bulkPasswordResetTarget,
    $transaction: async (run: (client: unknown) => Promise<unknown>) => {
      const client =
        failingTargets.size === 0
          ? transactionClient
          : {
              ...transactionClient,
              // `user.updateMany` is the first statement of the block; make it the
              // one that fails so the fault happens before anything is written.
              user: {
                findFirst: userFindFirst,
                updateMany: jest.fn(async (args: FlagWrite) => {
                  if (failingTargets.has(String(flattenWhere(args.where).id))) {
                    throw new Error('database write failed');
                  }
                  return updateMany(args);
                }),
              },
            };
      return run(client);
    },
  };

  /**
   * W2.24 (`BA-security-03`): the aggregate entry now goes through the durable
   * privileged-audit writer instead of a fire-and-forget insert. This fake keeps
   * the two observable behaviours of the real one: a healthy write lands
   * immediately (`delivered`), and during an outage the event is parked as a
   * durable intent (`pending`) that a later replay turns into exactly one row.
   */
  const pendingAuditIntents: Record<string, unknown>[] = [];
  let auditOutage = false;
  const privilegedAudit = {
    record: jest.fn(async (input: Record<string, unknown>) => {
      if (auditOutage) {
        pendingAuditIntents.push(input);
        return 'pending' as const;
      }
      try {
        await recordAuditEntry(prisma as never, input as never);
        return 'delivered' as const;
      } catch {
        // The real writer never throws: a failed immediate write is a durable
        // intent, and only a failed *intent* write reads as `unavailable`.
        pendingAuditIntents.push(input);
        return 'unavailable' as const;
      }
    }),
  };

  /** W2.66 (`BA-security-11`): failures are counted, so the double records them. */
  const metrics = { record: jest.fn(async () => undefined) };

  function createService(): BulkPasswordResetService {
    const stepUpPolicy = new StepUpPolicyService(
      { isEnabled: mfaIsEnabled, verify: mfaVerify } as never,
      { consumeFreshConfirmation } as never,
      { findById } as never,
    );
    return new BulkPasswordResetService(
      prisma as never,
      stepUpPolicy,
      { revokeAll } as never,
      { invalidateUsers } as never,
      privilegedAudit as never,
      metrics as never,
    );
  }

  const caller = { subjectId: 'super-1', sessionId: 'session-1' };

  /**
   * Stateful model of the `mustChangePassword` column, so the conditional flag
   * write reports exactly what the database would: 1 for a row that was still
   * `false`, 0 for one a previous run already flagged.
   */
  let flagState = new Map<string, boolean>();

  function setCandidates(list: Candidate[]): void {
    /*
      W2.50 (`BA-security-06`): the SuperAdmin exclusion is now part of the query
      (`bulkResetEligibleUserWhere`), so the fake applies it too — a candidate list that still
      contains a SuperAdmin must not make it look like the service would target it.
    */
    const eligible = list.filter(
      (user) => !user.userRoles.some((userRole) => userRole.role.key === 'SUPER_ADMIN'),
    );
    findMany.mockResolvedValue(eligible);
    flagState = new Map(eligible.map((user) => [user.id, user.mustChangePassword]));
    refusedAfterListing.clear();
  }

  /** Flag writes only (the second user write in a block is the cutoff). */
  function flagWrites(): FlagWrite[] {
    return updateMany.mock.calls
      .map((call) => call[0] as FlagWrite)
      .filter((args) => 'mustChangePassword' in (args.data ?? {}));
  }

  /** Cutoff writes (`tokensInvalidBefore` + cleared exception). */
  function cutoffWrites(): FlagWrite[] {
    return updateMany.mock.calls
      .map((call) => call[0] as FlagWrite)
      .filter((args) => 'tokensInvalidBefore' in (args.data ?? {}));
  }

  /** Ids inside a composed (`AND`) where clause — the predicate travels with the write. */
  function writeTargets(writes: FlagWrite[]): string[] {
    return writes.map((write) => String(flattenWhere(write.where).id));
  }

  /** The eligibility fragment a write carries, so a spec can prove it travelled along. */
  function writeEligibility(writes: FlagWrite[]): Record<string, unknown>[] {
    return writes.map((write) => flattenWhere(write.where));
  }

  function sessionWrites(): SessionWrite[] {
    return userSessionUpdateMany.mock.calls.map((call) => call[0] as SessionWrite);
  }

  beforeEach(() => {
    consumeFreshConfirmation.mockReset().mockResolvedValue(false);
    mfaIsEnabled.mockReset().mockResolvedValue(true);
    mfaVerify.mockReset().mockResolvedValue('totp');
    findById.mockReset().mockResolvedValue({
      id: 'super-1',
      email: 'super@example.com',
      isActive: true,
      isLocalOnly: true,
      roleKeys: ['SUPER_ADMIN'],
    });
    revokeAll.mockReset().mockResolvedValue(1);
    invalidateUsers.mockReset().mockResolvedValue(undefined);
    findMany.mockReset();
    setCandidates([candidate('user-1'), candidate('user-2', true)]);
    updateMany.mockReset().mockImplementation(async ({ where }: FlagWrite) => {
      const flat = flattenWhere(where);
      // The cutoff write is unconditional; the flag write is conditional on
      // `mustChangePassword: false`, so it reports 0 for an already-flagged row.
      if (flat.mustChangePassword === undefined) return { count: 1 };
      const id = String(flat.id);
      if (flagState.get(id) === true) return { count: 0 };
      flagState.set(id, true);
      return { count: 1 };
    });
    queryRaw.mockClear();
    userFindFirst.mockClear();
    refusedAfterListing.clear();
    userSessionUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    factorDelete.mockReset().mockResolvedValue({ count: 0 });
    invalidateUsers.mockReset().mockResolvedValue(undefined);
    failingTargets = new Set();
    manifestRuns.length = 0;
    manifestTargets.length = 0;
    auditRows.length = 0;
    pendingAuditIntents.length = 0;
    auditOutage = false;
    auditClient.auditLog.create.mockClear();
  });

  it('accepts a fresh passkey step-up for its own purpose and skips TOTP entirely', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);

    const result = await createService().execute(caller, {});

    expect(consumeFreshConfirmation).toHaveBeenCalledWith(
      'session-1',
      bulkPasswordResetStepUpPurpose,
      // W2.49: subject-bound consumption.
      'super-1',
    );
    expect(bulkPasswordResetStepUpPurpose).toBe('bulk-password-reset');
    expect(mfaVerify).not.toHaveBeenCalled();
    expect(findById).toHaveBeenCalledWith('super-1');
    expect(result).toEqual({
      eligibleUsers: 2,
      changedUsers: 1,
      revokedSessions: 2,
      failedUsers: 0,
      pendingUsers: 0,
      skippedUsers: 0,
      status: 'COMPLETE',
      // W2.51: the durable operation the caller can read back by id.
      operationId: expect.any(String),
    });
  });

  it('requires a current TOTP code when there is no fresh passkey step-up', async () => {
    const result = await createService().execute(caller, { code: ' 123456 ' });

    expect(mfaIsEnabled).toHaveBeenCalledWith('super-1');
    expect(mfaVerify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'super-1' }),
      '123456',
    );
    expect(result.eligibleUsers).toBe(2);
  });

  it('refuses an account with no second factor instead of proceeding without proof', async () => {
    mfaIsEnabled.mockResolvedValue(false);

    await expect(createService().execute(caller, { code: '123456' })).rejects.toMatchObject({
      response: { code: 'IDENTITY_CONFIRMATION_REQUIRED', method: 'totp' },
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(userSessionUpdateMany).not.toHaveBeenCalled();
    expect(revokeAll).not.toHaveBeenCalled();
  });

  it('never lets a legacy token without a session id use the passkey marker', async () => {
    mfaIsEnabled.mockResolvedValue(false);
    consumeFreshConfirmation.mockResolvedValue(true);

    await expect(
      createService().execute({ subjectId: 'super-1', sessionId: null }, {}),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(consumeFreshConfirmation).not.toHaveBeenCalled();
  });

  it('rejects a wrong TOTP code and writes nothing', async () => {
    mfaVerify.mockRejectedValue(new AccountSecurityError('MFA_INVALID_CODE'));

    await expect(createService().execute(caller, { code: '000000' })).rejects.toBeDefined();
    expect(updateMany).not.toHaveBeenCalled();
    expect(revokeAll).not.toHaveBeenCalled();
  });

  it('only targets the accounts the application itself manages a password for', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    setCandidates([candidate('user-1'), candidate('super-2', false, 'SUPER_ADMIN')]);

    const result = await createService().execute(caller, {});

    const where = findMany.mock.calls[0]![0].where;
    expect(where).toMatchObject({
      isActive: true,
      isLocalOnly: true,
      localPasswordHash: { not: null },
      entraObjectId: null,
      directoryObjectGuid: null,
      anonymizedAt: null,
    });
    expect(result.eligibleUsers).toBe(1);
    expect(writeEligibility(flagWrites())[0]).toMatchObject({
      id: 'user-1',
      mustChangePassword: false,
      // W2.50: the eligibility predicate is repeated in the write itself.
      isActive: true,
      isLocalOnly: true,
      anonymizedAt: null,
    });
    expect(sessionWrites().map((args) => args.where)).toEqual([{ userId: 'user-1', revokedAt: null }]);
    expect(revokeAll).toHaveBeenCalledTimes(1);
    expect(revokeAll).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', actorUserId: 'super-1' }),
    );
  });

  it('blocks every eligible account durably before the accelerator runs, factor enrolment intact', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);

    const result = await createService().execute(caller, {});

    // The block is per-account, not one bulk write: each target got its own
    // cutoff and its own conditional flag write.
    // One conditional flag write per target; only the still-unflagged row flips,
    // which is what `changedUsers` reports.
    expect(writeTargets(flagWrites())).toEqual(['user-1', 'user-2']);
    for (const write of flagWrites()) {
      expect(flattenWhere(write.where)).toMatchObject({ mustChangePassword: false });
      expect(write.data).toEqual({ mustChangePassword: true });
    }
    // The cutoff is unconditional (a repeat run must re-assert it) and clears the
    // exception another flow may have left behind.
    expect(cutoffWrites()).toHaveLength(2);
    expect(writeTargets(cutoffWrites())).toEqual(['user-1', 'user-2']);
    for (const write of cutoffWrites()) {
      expect(write.data).toMatchObject({ tokensInvalidBeforeExceptJti: null });
      expect(write.data.tokensInvalidBefore).toBeInstanceOf(Date);
    }
    // Every live session row is revoked inside the same transaction.
    expect(sessionWrites()).toEqual([
      {
        where: { userId: 'user-1', revokedAt: null },
        data: expect.objectContaining({ revokedReason: 'admin', revokedByUserId: 'super-1' }),
      },
      {
        where: { userId: 'user-2', revokedAt: null },
        data: expect.objectContaining({ revokedReason: 'admin', revokedByUserId: 'super-1' }),
      },
    ]);
    // A forced password change is not an identity change: MFA survives.
    expect(factorDelete).not.toHaveBeenCalled();
    expect(revokeAll.mock.calls.map((call) => call[0].userId)).toEqual(['user-1', 'user-2']);
    expect(invalidateUsers).toHaveBeenCalledWith(['user-1', 'user-2']);
    expect(result).toEqual({
      eligibleUsers: 2,
      changedUsers: 1,
      revokedSessions: 2,
      failedUsers: 0,
      pendingUsers: 0,
      skippedUsers: 0,
      status: 'COMPLETE',
      // W2.51: the durable operation the caller can read back by id.
      operationId: expect.any(String),
    });
  });

  it('keeps every target blocked when the session registry is down, and says PARTIAL', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    revokeAll.mockRejectedValue(new Error('session registry unavailable'));

    const result = await createService().execute(caller, {});

    // The durable half committed for both targets despite the outage: cutoff,
    // revoked rows and the flag are all there.
    expect(cutoffWrites()).toHaveLength(2);
    expect(sessionWrites()).toHaveLength(2);
    expect(flagWrites()).toHaveLength(2);
    // No target was left usable, so nothing counts as failed — but the run is not
    // a finished one either.
    expect(result).toEqual({
      eligibleUsers: 2,
      changedUsers: 1,
      revokedSessions: 2,
      failedUsers: 0,
      pendingUsers: 2,
      skippedUsers: 0,
      status: 'PARTIAL',
      // W2.51: the durable operation the caller can read back by id.
      operationId: expect.any(String),
    });
    expect(auditRows[0]!.metadata).toMatchObject({ pendingUsers: 2, status: 'PARTIAL' });
  });

  it('rolls a target back whole when its block cannot be committed and reports it as failed', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    setCandidates([candidate('user-1'), candidate('user-2'), candidate('user-3')]);
    failingTargets = new Set(['user-2']);

    const result = await createService().execute(caller, {});

    expect(result).toEqual({
      eligibleUsers: 3,
      changedUsers: 2,
      revokedSessions: 2,
      failedUsers: 1,
      pendingUsers: 0,
      skippedUsers: 0,
      status: 'PARTIAL',
      // W2.51: the durable operation the caller can read back by id.
      operationId: expect.any(String),
    });
    // The failed target is never "accelerated": it keeps working until a repeat run
    // commits its block, so pretending its session was revoked would be a lie.
    expect(revokeAll.mock.calls.map((call) => call[0].userId)).toEqual(['user-1', 'user-3']);
    expect(invalidateUsers).toHaveBeenCalledWith(['user-1', 'user-3']);
    /*
      W2.51 (`BA-security-07`): the failure is now durable state, not a log line. The target keeps
      its own attempt count and a coded reason, its next attempt is scheduled, and the operation is
      explicitly *not* closed — a run that still has a retry in front of it must not look finished.
    */
    const failed = manifestTargets.find((target) => target.userId === 'user-2')!;
    expect(failed).toMatchObject({ status: 'FAILED', attempts: 1, lastError: 'BLOCK_FAILED' });
    expect(failed.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(manifestRuns[0]!.status).toBe('RUNNING');
    expect(auditRows).toHaveLength(0);
  });

  /*
    W2.51 (`BA-security-07`): the manifest is committed *before* the first block, keyed per run, and
    the handle an operator sees is a digest of the account id — correlatable with a ticket for this
    one operation, useless outside it.
  */
  it('commits the manifest before the first block, with a per-run hash instead of an account id', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);

    const result = await createService().execute(caller, {});

    expect(bulkPasswordResetRun.create.mock.invocationCallOrder[0]!).toBeLessThan(
      updateMany.mock.invocationCallOrder[0]!,
    );
    expect(manifestRuns).toHaveLength(1);
    expect(manifestRuns[0]).toMatchObject({
      actorUserId: 'super-1',
      // A fresh passkey confirmation is the method that was used, and it is recorded as such.
      stepUpMethod: 'passkey',
      status: 'COMPLETE',
    });
    expect(manifestTargets.map((target) => target.userId)).toEqual(['user-1', 'user-2']);
    for (const target of manifestTargets) {
      expect(target.subjectHash).toBe(bulkResetSubjectHash(result.operationId, target.userId));
      expect(target.subjectHash).toMatch(/^[a-f0-9]{64}$/);
    }
    // The same account in a second operation is not correlatable through the manifest.
    const second = await createService().execute(caller, {});
    expect(second.operationId).not.toBe(result.operationId);
    const repeated = manifestTargets.find(
      (target) => target.runId === second.operationId && target.userId === 'user-1',
    )!;
    expect(repeated.subjectHash).not.toBe(
      manifestTargets.find((target) => target.runId === result.operationId && target.userId === 'user-1')!
        .subjectHash,
    );
  });

  it('retries a failed block with a backoff and dead-letters it after three attempts', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    setCandidates([candidate('user-1'), candidate('user-2')]);
    failingTargets = new Set(['user-2']);
    const service = createService();

    const result = await service.execute(caller, {});
    const runId = result.operationId;

    // The first backoff is the ladder's first rung, so the retry is not a busy loop.
    const target = (): ManifestTarget => manifestTargets.find((row) => row.userId === 'user-2')!;
    const firstWait = target().nextAttemptAt.getTime() - Date.now();
    expect(firstWait).toBeGreaterThan(0);
    expect(firstWait).toBeLessThanOrEqual(bulkResetBackoffMs(1));

    for (const expectedAttempts of [2, 3]) {
      // The dispatcher waits for `nextAttemptAt`; the spec just moves the clock forward.
      for (const row of manifestTargets) row.nextAttemptAt = new Date(0);
      await service.processRun(runId);
      expect(target().attempts).toBe(expectedAttempts);
    }

    expect(target()).toMatchObject({
      status: 'DEAD_LETTER',
      lastError: 'BLOCK_EXHAUSTED',
    });
    expect(target().finishedAt).not.toBeNull();
    const operation = await service.operation(runId);
    expect(operation).toMatchObject({
      status: 'PARTIAL',
      counts: { failedUsers: 1, changedUsers: 1, status: 'PARTIAL' },
    });
    // Three passes over the same operation, exactly one journal entry, and it is PII-free.
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.metadata).toMatchObject({ failedUsers: 1, status: 'PARTIAL' });
    expect(JSON.stringify(operation)).not.toContain('user-2');
  });

  /*
    W2.66 (`BA-security-11`): a failed block has to be correlatable. The old warning
    said only `attempt=1 dead=false` — no run, no target, no class, no backlog — so an
    operator could neither find the durable row nor alarm on the rate.
  */
  it('reports a failed block as a structured event naming the durable rows and the backlog', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    setCandidates([candidate('user-1'), candidate('user-2')]);
    failingTargets = new Set(['user-2']);
    metrics.record.mockClear();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = createService();

    const result = await service.execute(caller, {});

    const events = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.startsWith('{"event":"bulk-password-reset.target-failure"'))
      .map((message) => JSON.parse(message) as Record<string, unknown>);
    expect(events.length).toBeGreaterThan(0);
    const failed = events[0]!;
    expect(failed).toMatchObject({
      event: 'bulk-password-reset.target-failure',
      failure: 'block-failed',
      runId: result.operationId,
      attempt: 1,
      terminal: false,
    });
    expect(typeof failed.targetId).toBe('string');
    // The backlog is the number of targets the run has not finished — an alarm threshold.
    expect(failed.backlog).toBeGreaterThan(0);
    // Non-PII: the durable row and the class, never the account identifier.
    expect(JSON.stringify(failed)).not.toContain('user-2');
    expect(metrics.record).toHaveBeenCalledWith('bulk-reset-failures');
    warn.mockRestore();
  });

  /*
    The acceptance sentence: *a restart mid-operation continues the work and the operator sees a
    terminal status without PII leakage*. The fixture below is exactly the row set a process that
    died between two targets leaves behind — one target blocked with its accelerator still pending,
    one claimed (`RUNNING`, lease held), the run still `RUNNING`.
  */
  it('finishes an operation a crashed worker left behind, and journals it once', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    const service = createService();
    const stale = new Date(Date.now() - 60_000);
    manifestRuns.push({
      id: 'runcrashed0000000000001',
      status: 'RUNNING',
      actorUserId: 'super-1',
      stepUpMethod: 'passkey',
      eligibleUsers: 2,
      changedUsers: 0,
      revokedSessions: 0,
      failedUsers: 0,
      pendingUsers: 0,
      skippedUsers: 0,
      createdAt: stale,
      updatedAt: stale,
      completedAt: null,
    });
    manifestTargets.push(
      crashedTarget({
        id: 'targetcrashed000000001',
        userId: 'user-1',
        subjectHash: bulkResetSubjectHash('runcrashed0000000000001', 'user-1'),
        status: 'BLOCKED',
        attempts: 1,
        flagged: true,
        sessions: 1,
        acceleratorPending: true,
        blockedAt: stale,
        finishedAt: stale,
      }),
      // The claim of this one is a lease: its worker died holding it, and the lease has expired.
      crashedTarget({
        id: 'targetcrashed000000002',
        userId: 'user-2',
        subjectHash: bulkResetSubjectHash('runcrashed0000000000001', 'user-2'),
        status: 'RUNNING',
        attempts: 1,
        nextAttemptAt: stale,
      }),
    );
    // A second operation started moments ago must not be touched by this pass.
    manifestRuns.push({
      ...manifestRuns[0]!,
      id: 'runfresh000000000000001',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    expect(await service.resumePending()).toBe(1);

    const resumed = manifestRuns.find((run) => run.id === 'runcrashed0000000000001')!;
    expect(resumed).toMatchObject({
      status: 'COMPLETE',
      changedUsers: 1,
      // One session revoked by the crashed pass, one by the resumed one.
      revokedSessions: 2,
      failedUsers: 0,
      pendingUsers: 0,
    });
    expect(resumed.completedAt).not.toBeNull();
    // The interrupted target is claimed again after its lease and finished; both accelerators ran.
    expect(manifestTargets.filter((target) => target.runId === resumed.id)).toEqual([
      expect.objectContaining({ status: 'BLOCKED', acceleratorPending: false, flagged: true }),
      expect.objectContaining({ status: 'BLOCKED', acceleratorPending: false, flagged: false }),
    ]);
    // The fresh operation still belongs to its own (living) worker.
    expect(manifestRuns.find((run) => run.id === 'runfresh000000000000001')!.status).toBe('RUNNING');
    // One journal entry, and the operator's view carries hashes and codes only.
    expect(auditRows).toHaveLength(1);
    const operation = await service.operation('runcrashed0000000000001');
    expect(operation).toMatchObject({ status: 'COMPLETE', counts: { changedUsers: 1 } });
    expect(operation!.targets.map((target) => target.status)).toEqual(['BLOCKED', 'BLOCKED']);
    const serialized = JSON.stringify(operation);
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('user-2');
    expect(serialized).not.toContain('@');
    // Listing is how an operator finds the run whose response was lost: newest first, counts only.
    const recent = await service.recentOperations();
    expect(recent.map((run) => run.operationId)).toContain('runcrashed0000000000001');
    expect(JSON.stringify(recent)).not.toContain('user-1');
  });

  it('is idempotent and converging: a repeat run re-asserts the cutoff, changes nothing, revokes the rest', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    // Nothing is left flagged, so the conditional write reports zero rows.
    setCandidates([candidate('user-1', true), candidate('user-2', true)]);

    const result = await createService().execute(caller, {});

    expect(flagWrites()).toHaveLength(2);
    expect(cutoffWrites()).toHaveLength(2);
    expect(revokeAll).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      eligibleUsers: 2,
      changedUsers: 0,
      revokedSessions: 2,
      failedUsers: 0,
      pendingUsers: 0,
      skippedUsers: 0,
      status: 'COMPLETE',
      // W2.51: the durable operation the caller can read back by id.
      operationId: expect.any(String),
    });
  });

  it('journals one aggregate entry with counts, status and no identifiers', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);

    await createService().execute(caller, {});

    expect(auditRows).toHaveLength(1);
    const row = auditRows[0]!;
    expect(row.action).toBe('auth.admin_bulk_password_reset');
    expect(row.entityType).toBe('user');
    expect(row.entityId).toBe('super-1');
    expect(row.actorUserId).toBe('super-1');
    expect(row.metadata).toEqual({
      eligibleUsers: 2,
      changedUsers: 1,
      revokedSessions: 2,
      failedUsers: 0,
      pendingUsers: 0,
      skippedUsers: 0,
      status: 'COMPLETE',
    });
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('user-2');
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('123456');
  });

  /*
    W2.24 (`BA-security-03`): audit outage. An emergency reset must not fail
    because the audit table is unavailable, and the record must not vanish
    either: the run reports the same status, the event is parked once, and a
    replay after recovery produces exactly one correlated entry.
  */
  it('completes the reset during an audit outage and replays exactly one entry afterwards', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    auditOutage = true;

    const result = await createService().execute(caller, {});

    expect(result.status).toBe('COMPLETE');
    expect(auditRows).toHaveLength(0);
    expect(pendingAuditIntents).toHaveLength(1);
    expect(pendingAuditIntents[0]).toMatchObject({
      action: 'auth.admin_bulk_password_reset',
      entityId: 'super-1',
      actorUserId: 'super-1',
    });

    // Recovery: the parked intent is delivered, and delivering it twice is
    // still one row because the key belongs to the event, not to the attempt.
    auditOutage = false;
    const intent = pendingAuditIntents[0]!;
    await recordAuditEntry(prisma as never, intent as never);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ action: 'auth.admin_bulk_password_reset', entityId: 'super-1' });
    expect(auditRows[0]!.metadata).toMatchObject({ status: 'COMPLETE', changedUsers: 1 });
  });

  it('never fails the action when the audit write fails', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    auditClient.auditLog.create.mockRejectedValueOnce(new Error('audit database down'));

    await expect(createService().execute(caller, {})).resolves.toMatchObject({
      changedUsers: 1,
    });
  });

  it('never fails the action when the principal cache invalidation fails', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    invalidateUsers.mockRejectedValueOnce(new Error('redis down'));

    await expect(createService().execute(caller, {})).resolves.toMatchObject({
      revokedSessions: 2,
    });
  });

  /*
    Paket 5.4.0-f acceptance, pinned in one place: the action reads as one call —
    the blocked set is exactly what the database query returned minus every
    SuperAdmin, the revocation carries the admin actor and the bulk reason, and
    no password (no hash, no temporary value) is written anywhere.
  */
  /*
    W2.50 (`BA-security-06`): the list is a snapshot. A target that becomes a SuperAdmin, gets
    linked to the directory or is deactivated between the listing and its block must be left alone —
    the transaction re-reads the predicate under the row lock instead of trusting the snapshot.
  */
  it('leaves a target untouched when it stops being eligible between the listing and its block', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    setCandidates([candidate('user-1'), candidate('user-2')]);
    // `user-2` was promoted to SuperAdmin after the list was read.
    refusedAfterListing.add('user-2');

    const result = await createService().execute(caller, {});

    expect(result).toMatchObject({
      eligibleUsers: 2,
      changedUsers: 1,
      revokedSessions: 1,
      skippedUsers: 1,
      failedUsers: 0,
      pendingUsers: 0,
      // A skip is not a failure: nothing is left waiting for a repeat run.
      status: 'COMPLETE',
    });
    // Exactly one target was written, and it was not the promoted account.
    expect(writeTargets(flagWrites())).toEqual(['user-1']);
    expect(writeTargets(cutoffWrites())).toEqual(['user-1']);
    expect(sessionWrites().map((args) => args.where)).toEqual([{ userId: 'user-1', revokedAt: null }]);
    expect(revokeAll).toHaveBeenCalledTimes(1);
    expect(revokeAll).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }));
    // The row is locked **before** the predicate is re-read, and both come before any write, so a
    // grant that commits in between is either visible to us or waits for our commit.
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(userFindFirst).toHaveBeenCalledTimes(2);
    const order = [
      queryRaw.mock.invocationCallOrder[0]!,
      userFindFirst.mock.invocationCallOrder[0]!,
      updateMany.mock.invocationCallOrder[0]!,
    ];
    expect(order[0]).toBeLessThan(order[1]!);
    expect(order[1]).toBeLessThan(order[2]!);
    // The aggregate entry reports the skip instead of hiding it.
    expect(auditRows[0]!.metadata).toMatchObject({ skippedUsers: 1, status: 'COMPLETE' });
  });

  it('blocks only the local accounts on a mixed page, and writes no password', async () => {
    consumeFreshConfirmation.mockResolvedValue(true);
    setCandidates([
      candidate('user-1'),
      candidate('super-9', false, 'SUPER_ADMIN'),
      candidate('user-2', true),
    ]);

    const result = await createService().execute(caller, {});

    expect(result).toMatchObject({ eligibleUsers: 2, changedUsers: 1, failedUsers: 0 });
    // Exactly the two local accounts, never the SuperAdmin — in every write.
    expect(writeTargets(flagWrites())).toEqual(['user-1', 'user-2']);
    expect(writeTargets(cutoffWrites())).toEqual(['user-1', 'user-2']);
    // The SuperAdmin is nowhere in the predicate that reached the database either.
    expect(JSON.stringify(updateMany.mock.calls)).not.toContain('super-9');
    expect(revokeAll.mock.calls.map((call) => call[0])).toEqual([
      { userId: 'user-1', reason: 'admin', actorUserId: 'super-1' },
      { userId: 'user-2', reason: 'admin', actorUserId: 'super-1' },
    ]);

    // Nothing in this action may carry a credential: the only user writes are the
    // flag and the cutoff, and no argument of any call mentions a hash or a
    // temporary password (the flag's own name is the expected mention).
    // W2.50: the eligibility predicate in `where` names `localPasswordHash` as a null check; what
    // matters is that no write ever carries a password **value**.
    expect(JSON.stringify(updateMany.mock.calls.map((call) => (call[0] as FlagWrite).data))).not.toMatch(
      /localPasswordHash|passwordHash|temporaryPassword|bcrypt|argon/i,
    );
    for (const write of flagWrites()) {
      expect(Object.keys(write.data)).toEqual(['mustChangePassword']);
    }
    for (const write of cutoffWrites()) {
      expect(Object.keys(write.data).sort()).toEqual([
        'tokensInvalidBefore',
        'tokensInvalidBeforeExceptJti',
      ]);
    }
    expect(Object.keys(sessionWrites()[0]!.data).sort()).toEqual([
      'revokedAt',
      'revokedByUserId',
      'revokedReason',
    ]);
  });
});
