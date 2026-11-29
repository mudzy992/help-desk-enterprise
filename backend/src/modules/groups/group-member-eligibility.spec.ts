import type { PrismaService } from '../../common/prisma/prisma.service';
import { addGroupMember } from './add-group-member';
import {
  groupMemberIneligibilityReason,
  isEligibleForGroupMembership,
  type GroupMemberEligibilityRow,
} from './group-member-eligibility';
import { GroupsError } from './groups.error';

jest.mock('./record-group-change', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordGroupChange: jest.fn(
      createAuditWriterDouble(
        'recordGroupChange',
        jest.requireActual('./record-group-change').recordGroupChange,
      ).run,
    ),
  };
});

/**
 * W2.39 (`BA-groups-04`) — latentno članstvo neaktivnih računa.
 *
 * Nalaz: `addMember` je učitavao samo `user.id`, pa je deaktiviran, direktorijski
 * deaktiviran ili anonimizovan račun mogao dobiti red u `group_member`. Grupa nosi
 * dozvole, pa je to bio **unaprijed plaćen grant**: reaktivacija (koju radi
 * direktorijska sinhronizacija, bez nove membership odluke) aktivira prava sama.
 *
 * Ovaj spek dokazuje tri stvari koje nalaz traži:
 *
 * 1. sva tri lifecycle stanja se odbijaju, sa razlogom i **bez ijednog upisa**;
 * 2. odbijanje je atomsko — ako se račun deaktivira između čitanja i upisa,
 *    transakcija se poništava (nema članstva, nema audita, nema bumpa);
 * 3. reaktivacija **ne** aktivira ranije odbijen grant; članstvo mora ponovo da se
 *    zatraži, i tada prolazi.
 *
 * `recordGroupChange` ide kroz stvarni pisac (W2.38), pa bi neispravan audit
 * payload ili nedozvoljen metadata ključ oborio ovaj spek.
 */
describe('group membership eligibility (W2.39 / BA-groups-04)', () => {
  const activeRow: GroupMemberEligibilityRow = {
    isActive: true,
    anonymizedAt: null,
    directoryDeactivatedAt: null,
  };

  describe('the pure policy', () => {
    it('accepts an active account', () => {
      expect(groupMemberIneligibilityReason(activeRow)).toBeNull();
      expect(isEligibleForGroupMembership(activeRow)).toBe(true);
    });

    it('rejects a deactivated account as inactive', () => {
      expect(groupMemberIneligibilityReason({ ...activeRow, isActive: false })).toBe('inactive');
    });

    it('names the directory deactivation before the generic inactive flag', () => {
      expect(
        groupMemberIneligibilityReason({
          ...activeRow,
          isActive: false,
          directoryDeactivatedAt: new Date('2026-11-01T00:00:00.000Z'),
        }),
      ).toBe('directory_deactivated');
    });

    it('treats anonymization as final and most specific', () => {
      expect(
        groupMemberIneligibilityReason({
          isActive: false,
          anonymizedAt: new Date('2026-11-02T00:00:00.000Z'),
          directoryDeactivatedAt: new Date('2026-11-01T00:00:00.000Z'),
        }),
      ).toBe('anonymized');
    });

    it('is fail-closed for a row that does not say the account is active', () => {
      // A test double that forgets the column must not silently pass the gate.
      expect(groupMemberIneligibilityReason({} as GroupMemberEligibilityRow)).toBe('inactive');
    });
  });

  describe('addGroupMember', () => {
    const groupRecord = {
      id: 'group-1',
      name: 'IT Support',
      key: 'it-support',
      organizationalUnitId: 'ou-1',
      organizationalUnit: { id: 'ou-1', ouPath: 'OU=IT', name: 'IT' },
      isFallback: false,
      isProblemGroup: false,
      isCabGroup: false,
      members: [],
      _count: { members: 0 },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    // `afterWrite` lets one test make the pre-flight pass and the committed row
    // ineligible — the race a read-only check cannot see.
    type HarnessOptions = {
      user?: Partial<GroupMemberEligibilityRow> | null;
      afterWrite?: GroupMemberEligibilityRow;
    };

    function harness(options: HarnessOptions = {}) {
      const userRow =
        options.user === null
          ? null
          : {
              id: 'user-1',
              isActive: true,
              anonymizedAt: null,
              directoryDeactivatedAt: null,
              ...options.user,
            };
      const created = jest.fn().mockResolvedValue({ id: 'member-1' });
      const audited = jest.fn().mockResolvedValue(undefined);
      const bumped = jest.fn();
      const committed = { value: 0 };

      const transaction = {
        groupMember: { create: created },
        user: {
          // The guarded update returns the row as stored **after** the write, which
          // is what the in-transaction check reads.
          update: jest.fn(async () => {
            if (options.afterWrite !== undefined) {
              return { authzVersion: 4, ...options.afterWrite };
            }
            const row = (userRow ?? {}) as Partial<GroupMemberEligibilityRow>;
            bumped();
            committed.value = 4;
            return {
              authzVersion: 4,
              isActive: row.isActive,
              anonymizedAt: row.anonymizedAt ?? null,
              directoryDeactivatedAt: row.directoryDeactivatedAt ?? null,
            };
          }),
        },
        auditLog: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: audited,
        },
        $executeRaw: jest.fn().mockResolvedValue(1),
      };

      const prisma = {
        group: { findUnique: jest.fn().mockResolvedValue(groupRecord) },
        groupMember: { findUnique: jest.fn().mockResolvedValue(null) },
        user: { findUnique: jest.fn().mockResolvedValue(userRow) },
        $transaction: jest.fn(async (run: (client: unknown) => Promise<unknown>) => {
          try {
            return await run(transaction);
          } catch (error) {
            committed.value = 0;
            throw error;
          }
        }),
      } as unknown as PrismaService & { $transaction: jest.Mock };

      return { prisma, created, audited, bumped, committed };
    }

    const run = (options: HarnessOptions, userId = 'user-1') => {
      const fake = harness(options);
      return {
        ...fake,
        result: addGroupMember(fake.prisma, groupRecord.id, userId),
      };
    };

    it('refuses an inactive account before opening a transaction', async () => {
      const fake = run({ user: { isActive: false } });

      await expect(fake.result).rejects.toMatchObject({
        name: 'GroupsError',
        code: 'USER_NOT_ELIGIBLE',
        details: { reason: 'inactive' },
      });
      expect(fake.prisma.$transaction).not.toHaveBeenCalled();
      expect(fake.created).not.toHaveBeenCalled();
      expect(fake.audited).not.toHaveBeenCalled();
    });

    it('refuses a directory-deactivated account and names the directory', async () => {
      const fake = run({
        user: { directoryDeactivatedAt: new Date('2026-11-01T00:00:00.000Z') },
      });

      await expect(fake.result).rejects.toMatchObject({
        code: 'USER_NOT_ELIGIBLE',
        details: { reason: 'directory_deactivated' },
      });
      expect(fake.created).not.toHaveBeenCalled();
    });

    it('refuses an anonymized account', async () => {
      const fake = run({ user: { anonymizedAt: new Date('2026-11-02T00:00:00.000Z') } });

      await expect(fake.result).rejects.toMatchObject({
        code: 'USER_NOT_ELIGIBLE',
        details: { reason: 'anonymized' },
      });
      expect(fake.created).not.toHaveBeenCalled();
    });

    it('rolls back the membership when the account was deactivated after the pre-flight read', async () => {
      /*
        The pre-flight read says "active"; the row that the transaction locks says
        "inactive". Without the in-transaction check the membership would commit and
        become a latent grant, which is exactly BA-groups-04.
      */
      const fake = run({
        user: { isActive: true },
        afterWrite: { isActive: false, anonymizedAt: null, directoryDeactivatedAt: null },
      });

      await expect(fake.result).rejects.toMatchObject({
        code: 'USER_NOT_ELIGIBLE',
        details: { reason: 'inactive' },
      });
      expect(fake.created).toHaveBeenCalledTimes(1);
      expect(fake.committed.value).toBe(0);
    });

    it('does not let reactivation resurrect a rejected grant', async () => {
      const rejected = run({ user: { isActive: false } });
      await expect(rejected.result).rejects.toBeInstanceOf(GroupsError);
      expect(rejected.created).not.toHaveBeenCalled();

      // Same user, now active: nothing was stored, so the second attempt is a real
      // membership decision rather than a silent re-activation of an old row.
      const accepted = run({ user: { isActive: true } });
      await expect(accepted.result).resolves.toMatchObject({ id: groupRecord.id });
      expect(accepted.created).toHaveBeenCalledTimes(1);
      expect(accepted.committed.value).toBe(4);
    });

    it('still reports a missing user as not found, not as ineligible', async () => {
      const fake = run({ user: null });

      await expect(fake.result).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
      expect(fake.created).not.toHaveBeenCalled();
    });
  });
});
