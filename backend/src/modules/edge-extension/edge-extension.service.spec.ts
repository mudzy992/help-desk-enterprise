import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  invalidateActorGroupsCache,
  loadActorGroupMemberships,
} from '../../common/cache/scope-catalog-cache';
import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { PrismaService } from '../../common/prisma/prisma.service';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import { SettingsService } from '../settings/settings.service';
import { settingKeys } from '../settings/setting-keys';
import { edgeExtensionDenyReasons } from './edge-extension.constants';
import { EdgeExtensionService } from './edge-extension.service';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

jest.mock('../audit-log/record-audit-entry', () => {
  // W2.37d: validate against the real audit policy instead of silencing it.
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordAuditEntry: jest.fn(
      createAuditWriterDouble(
        'recordAuditEntry',
        jest.requireActual('../audit-log/record-audit-entry').recordAuditEntry,
      ).run,
    ),
  };
});

describe('EdgeExtensionService', () => {
  const originalDeskUrl = process.env.APP_PUBLIC_URL;
  const getSetting = jest.fn();
  const notificationFindFirst = jest.fn();
  const groupMemberFindMany = jest.fn();
  const auditFindFirst = jest.fn();
  let currentMemberships: readonly {
    readonly id: string;
    readonly groupId: string;
    readonly createdAt: Date;
  }[] = [];
  const recordAudit = recordAuditEntry as jest.MockedFunction<typeof recordAuditEntry>;

  const principal = {
    subjectId: 'user-1',
    email: 'ana@example.com',
    displayName: 'Ana',
    isLocalOnly: false,
  };

  const prisma = {
    notification: { findFirst: notificationFindFirst },
    groupMember: { findMany: groupMemberFindMany },
    auditLog: { findFirst: auditFindFirst },
  };
  const service = new EdgeExtensionService(
    prisma as unknown as PrismaService,
    { getSetting } as unknown as SettingsService,
  );

  beforeEach(() => {
    invalidateActorGroupsCache();
    getSetting.mockReset();
    notificationFindFirst.mockReset();
    groupMemberFindMany.mockReset();
    auditFindFirst.mockReset();
    recordAudit.mockReset();
    currentMemberships = [];
    groupMemberFindMany.mockImplementation(() => Promise.resolve(currentMemberships));
    process.env.APP_PUBLIC_URL = 'https://desk.ba101.top/';
    getSetting.mockImplementation((key: string) => {
      const values: Record<string, unknown> = {
        [settingKeys.privateAddonsEdge]: true,
        [settingKeys.privateEdgeExtensionEnabled]: true,
        [settingKeys.privateNotificationsEdgeEnabled]: true,
        [settingKeys.privateEdgeExtensionKillSwitchEnabled]: false,
        [settingKeys.privateEdgeExtensionWsEnabled]: true,
        [settingKeys.privateEdgeExtensionWsReconnectMaxBackoffSeconds]: 60,
        [settingKeys.privateEdgeExtensionWsMinClientVersion]: '',
        [settingKeys.privateEdgeExtensionNotificationsRedactedPreviews]: true,
        [settingKeys.privateEdgeExtensionReceiptsEnabled]: true,
        [settingKeys.privateEdgeExtensionEventsDedupEnabled]: true,
        [settingKeys.privateEdgeExtensionPollingFallbackEnabled]: true,
        [settingKeys.privateEdgeExtensionPollingFallbackIntervalSeconds]: 90,
        [settingKeys.privateEdgeExtensionAllowedEmailDomain]: 'example.com',
      };
      return Promise.resolve(values[key]);
    });
  });

  afterEach(() => {
    if (originalDeskUrl === undefined) {
      delete process.env.APP_PUBLIC_URL;
      return;
    }
    process.env.APP_PUBLIC_URL = originalDeskUrl;
  });

  it('denies bootstrap when the kill switch is engaged', async () => {
    getSetting.mockImplementation((key: string) => {
      if (key === settingKeys.privateEdgeExtensionKillSwitchEnabled) {
        return Promise.resolve(true);
      }
      if (key === settingKeys.privateAddonsEdge) {
        return Promise.resolve(true);
      }
      return Promise.resolve(true);
    });
    const result = await service.bootstrap(principal, '0.0.1');
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe(edgeExtensionDenyReasons.killSwitch);
    expect(result.deskPublicUrl).toBe('https://desk.ba101.top');
  });

  it('records a delivered receipt and is idempotent', async () => {
    notificationFindFirst.mockResolvedValue({ id: 'notif-1' });
    auditFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'audit-1',
    });
    const first = await service.recordReceipt(principal, {
      notificationId: 'notif-1',
      kind: 'delivered',
      eventId: 'notif-1',
    });
    const second = await service.recordReceipt(principal, {
      notificationId: 'notif-1',
      kind: 'delivered',
      eventId: 'notif-1',
    });
    expect(first).toEqual({
      accepted: true,
      duplicate: false,
      kind: 'delivered',
      notificationId: 'notif-1',
      eventId: 'notif-1',
    });
    expect(second.duplicate).toBe(true);
    expect(recordAudit).toHaveBeenCalledTimes(1);
  });

  it('immediately rejects an Edge receipt after authoritative group membership revocation', async () => {
    currentMemberships = [
      {
        id: 'membership-1',
        groupId: 'group-1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    notificationFindFirst.mockImplementation(
      ({ where }: { where: { OR?: readonly { readonly groupId?: string }[] } }) =>
        Promise.resolve(
          where.OR?.some((branch) => branch.groupId === 'group-1') ? { id: 'notif-group-1' } : null,
        ),
    );
    auditFindFirst.mockResolvedValue(null);

    await runWithRequestId('edge-receipt-before-revoke', async () => {
      await loadActorGroupMemberships(prisma as never, principal.subjectId);
      await expect(
        service.recordReceipt(principal, {
          notificationId: 'notif-group-1',
          kind: 'delivered',
        }),
      ).resolves.toMatchObject({ accepted: true, notificationId: 'notif-group-1' });
    });
    expect(groupMemberFindMany).toHaveBeenCalledTimes(2);

    currentMemberships = [];
    await runWithRequestId('edge-receipt-after-revoke', async () => {
      /*
        W2.25 (`BA-groups-02`): this used to assert the *opposite* — that the
        process cache still handed out the revoked snapshot "just as on a remote
        instance". That staleness was the finding: the snapshot is now served only
        while the actor's `authzVersion` matches, and with nothing published it is
        not served at all, so the revoked membership is already gone here.
      */
      await expect(
        loadActorGroupMemberships(prisma as never, principal.subjectId),
      ).resolves.toEqual([]);
      await expect(
        service.recordReceipt(principal, {
          notificationId: 'notif-group-1',
          kind: 'delivered',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    /*
      One more read than before W2.25: with no published `authzVersion` in scope the
      cache cannot be proven fresh, the authoritative read is used instead of
      the stale snapshot. In a real request the version rides along with the session
      read, so this costs nothing there.
    */
    expect(groupMemberFindMany).toHaveBeenCalledTimes(4);
    expect(notificationFindFirst.mock.calls[1]?.[0]?.where).toEqual({
      id: 'notif-group-1',
      userId: principal.subjectId,
    });
    expect(recordAudit).toHaveBeenCalledTimes(1);
  });

  it('rejects a receipt for another user notification', async () => {
    notificationFindFirst.mockResolvedValue(null);
    await expect(
      service.recordReceipt(principal, {
        notificationId: 'missing',
        kind: 'opened',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects receipts when the setting is off', async () => {
    getSetting.mockImplementation((key: string) => {
      if (key === settingKeys.privateEdgeExtensionReceiptsEnabled) {
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    });
    await expect(
      service.recordReceipt(principal, {
        notificationId: 'notif-1',
        kind: 'delivered',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
