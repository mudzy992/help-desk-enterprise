jest.mock('../../../common/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('../privacy-identity-confirmer', () => ({ PrivacyIdentityConfirmer: class PrivacyIdentityConfirmer {} }));
jest.mock('../../audit-log/record-audit-entry', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../../test-support/audit-writer-double');
  return {
    recordAuditEntry: jest.fn(
      createAuditWriterDouble(
        'recordAuditEntry',
        jest.requireActual('../../audit-log/record-audit-entry').recordAuditEntry,
      ).run,
    ),
  };
});
jest.mock('./anonymization.service', () => ({ AnonymizationService: class AnonymizationService {} }));

import { AnonymizationRequestService } from './anonymization-request.service';

const actor = { principal: { subjectId: 'admin-1' }, requestId: 'r', sessionId: 's' } as never;

function setup(overrides: { blockers?: string[]; email?: string; requireSecondApprover?: boolean } = {}) {
  process.env.PRIVACY_TOMBSTONE_KEY = 'unit-test-tombstone-key-012345';
  const created: unknown[] = [];
  const transaction = {
    $queryRaw: jest.fn(async () => []),
    privacyErasure: {
      count: jest.fn(async () => 0),
      create: jest.fn(async (args: unknown) => {
        created.push(args);
        return { id: 'er-1' };
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findUnique: jest.fn(async () => ({ userId: 'u-1' })),
    },
    auditLog: {},
    $executeRaw: jest.fn(),
  };
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ email: overrides.email ?? 'amra@example.com' })) },
    dataSubjectRequest: { count: jest.fn(async () => 1) },
    privacyErasure: {
      findUnique: jest.fn(async () => ({
        id: 'er-1',
        userId: 'u-1',
        status: 'PENDING_APPROVAL',
        requestedByUserId: 'admin-1',
        approvalDeadline: new Date(Date.now() + 86_400_000),
      })),
    },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(transaction)),
  };
  const anonymization = {
    blockers: jest.fn(async () => overrides.blockers ?? []),
    preview: jest.fn(async () => ({ ticketsInScope: 1, ticketsOnLegalHold: 0, textReplacements: 2, examples: [], counts: {} })),
    allocatePseudonym: jest.fn(async () => ({ tag: 'AB12', displayName: 'Bivši korisnik #AB12', email: 'x' })),
    getErasure: jest.fn(async (id: string) => ({ id })),
  };
  const confirmer = { confirm: jest.fn(async () => 'mfa') };
  const loader = {
    load: jest.fn(async () => ({ requireSecondApprover: overrides.requireSecondApprover ?? false, deleteOwnAttachmentsDefault: false })),
  };
  const queue = { add: jest.fn(async () => undefined), remove: jest.fn(async () => undefined) };
  const intents = { erasure: jest.fn(async () => undefined) };
  const service = new AnonymizationRequestService(
    prisma as never,
    anonymization as never,
    confirmer as never,
    loader as never,
    queue as never,
    intents as never,
  );
  return { service, queue, intents, confirmer, created, transaction };
}

describe('AnonymizationRequestService (§6.1)', () => {
  it('refuses a blocked user before asking for MFA', async () => {
    const { service, confirmer } = setup({ blockers: ['active'] });
    await expect(service.request('u-1', { confirmEmail: 'amra@example.com' }, actor)).rejects.toMatchObject({
      code: 'ANONYMIZATION_BLOCKED',
    });
    expect(confirmer.confirm).not.toHaveBeenCalled();
  });

  it('requires the typed e-mail to match (case-insensitive)', async () => {
    const { service } = setup();
    await expect(service.request('u-1', { confirmEmail: 'other@example.com' }, actor)).rejects.toMatchObject({
      code: 'CONFIRMATION_MISMATCH',
    });
  });

  it('records the intent in the same transaction that queues the erasure (W3.52)', async () => {
    const { service, queue, intents, created, transaction } = setup();
    await service.request('u-1', { confirmEmail: 'AMRA@example.com', code: '123456' }, actor);
    expect(created[0]).toMatchObject({ data: { status: 'QUEUED', approvalDeadline: null } });
    // The row and the intent share one transaction, so the queue is never the record.
    expect(intents.erasure).toHaveBeenCalledWith(transaction, 'er-1');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('waits for approval with four-eyes and writes no intent yet', async () => {
    const { service, intents, created } = setup({ requireSecondApprover: true });
    await service.request('u-1', { confirmEmail: 'amra@example.com' }, actor);
    expect(created[0]).toMatchObject({ data: { status: 'PENDING_APPROVAL' } });
    expect(intents.erasure).not.toHaveBeenCalled();
  });

  it('the approver must be a different SUPER_ADMIN', async () => {
    const { service } = setup();
    await expect(service.approve('er-1', '123456', actor)).rejects.toMatchObject({ code: 'APPROVER_MUST_DIFFER' });
    const other = { principal: { subjectId: 'admin-2' }, requestId: null, sessionId: null } as never;
    const { service: second, intents, transaction } = setup();
    await second.approve('er-1', '123456', other);
    expect(intents.erasure).toHaveBeenCalledWith(transaction, 'er-1');
  });
});
