import { createHmac, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { closeRedisClient } from '../../common/redis/close-redis-client';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import type { GlobalHttpRateLimitConfiguration } from '../../common/global-http-policy/global-http-rate-limit.configuration';
import {
  SupportBundleExportRequestStore,
  supportBundleExportRequestRedisKeys,
} from './support-bundle-export-request-store';
import { observabilityErrorCodes } from './observability.constants';
import { supportBundleExportPolicy } from './support-bundle-export-policy';
import type { SupportBundleExportRequestRecord } from './support-bundle-export-request.types';

const describeIfRedis = process.env.REDIS_HOST?.trim() ? describe : describe.skip;
const sharedSecret = Buffer.alloc(32, 0x92);
const nowMs = Date.now();
const rateConfiguration: GlobalHttpRateLimitConfiguration = {
  enabled: true,
  windowSeconds: 60,
  requestsPerWindow: 3_000,
  healthRequestsPerWindow: 300,
  keySecret: sharedSecret,
};

describeIfRedis('W9.18 support-bundle approval state (real Redis)', () => {
  jest.setTimeout(20_000);
  let firstClient: Redis;
  let secondClient: Redis;
  let requestIds: string[] = [];
  let actorIds: string[] = [];

  const makeRequest = (
    id: string,
    actor: string,
    createdAtMs = Date.now(),
    expiresAtMs = createdAtMs + supportBundleExportPolicy.requestValidityMs,
  ): SupportBundleExportRequestRecord => ({
    id,
    status: 'PENDING_AUDIT',
    requestedByUserId: actor,
    reason: 'Investigate a production outage',
    scope: ['audit', 'configuration'],
    auditSelection: {
      fromDate: '2026-10-01',
      throughDate: '2026-10-29',
      organizationalUnitId: null,
    },
    createdAt: new Date(createdAtMs).toISOString(),
    createdAtMs,
    expiresAtMs,
  });

  const storeFor = (client: Redis) =>
    new SupportBundleExportRequestStore(client, rateConfiguration);

  const actorKey = (actorUserId: string): string => {
    const digest = createHmac('sha256', sharedSecret)
      .update('help-desk-enterprise:support-bundle-approval:v1\0')
      .update(actorUserId)
      .digest('hex');
    return `${supportBundleExportRequestRedisKeys.actorPrefix}${digest}`;
  };

  beforeAll(() => {
    const baseConfiguration = loadRedisConfiguration();
    const redisConfiguration = {
      ...baseConfiguration,
      keyPrefix: `${baseConfiguration.keyPrefix}w918-approval-${randomUUID()}:`,
    };
    firstClient = createRedisClient(redisConfiguration);
    secondClient = createRedisClient(redisConfiguration);
    firstClient.on('error', () => undefined);
    secondClient.on('error', () => undefined);
  });

  afterEach(async () => {
    if (!firstClient) return;
    const keys = [
      supportBundleExportRequestRedisKeys.openIndex,
      ...requestIds.map((id) => `${supportBundleExportRequestRedisKeys.requestPrefix}${id}`),
      ...actorIds.map(actorKey),
    ];
    if (keys.length > 0) await firstClient.del(...keys).catch(() => 0);
    requestIds = [];
    actorIds = [];
  });

  afterAll(async () => {
    if (firstClient) await closeRedisClient(firstClient);
    if (secondClient) await closeRedisClient(secondClient);
  });

  it('enforces independent approval, exact scope, requester ownership, and one-time consumption across replicas', async () => {
    const requester = `requester-${randomUUID()}`;
    const approver = `approver-${randomUUID()}`;
    const first = storeFor(firstClient);
    const second = storeFor(secondClient);
    const record = makeRequest(randomUUID(), requester, nowMs);
    requestIds.push(record.id);
    actorIds.push(requester);

    await first.create(record);
    await expect(second.listOpen(nowMs)).resolves.toEqual([]);
    await expect(second.create(makeRequest(randomUUID(), requester, nowMs))).rejects.toMatchObject({
      code: observabilityErrorCodes.requestPending,
    });

    const pending = await first.transition({
      requestId: record.id,
      expectedStatus: 'PENDING_AUDIT',
      nextStatus: 'PENDING_APPROVAL',
      nowMs: nowMs + 1,
      expectedAuditSelection: record.auditSelection,
    });
    expect(pending.status).toBe('PENDING_APPROVAL');
    await expect(second.listOpen(nowMs + 1)).resolves.toMatchObject([
      { id: record.id, status: 'PENDING_APPROVAL' },
    ]);

    await expect(
      second.transition({
        requestId: record.id,
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVAL_AUDIT_PENDING',
        nowMs: nowMs + 2,
        actorUserId: requester,
        requireDifferentApprover: true,
        expectedScope: record.scope,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.approverMustDiffer });
    await expect(
      second.transition({
        requestId: record.id,
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVAL_AUDIT_PENDING',
        nowMs: nowMs + 2,
        actorUserId: approver,
        requireDifferentApprover: true,
        expectedScope: ['audit'],
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeMismatch });
    await expect(
      second.transition({
        requestId: record.id,
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVAL_AUDIT_PENDING',
        nowMs: nowMs + 2,
        actorUserId: approver,
        requireDifferentApprover: true,
        expectedScope: record.scope,
        expectedAuditSelection: {
          fromDate: '2026-10-02',
          throughDate: '2026-10-29',
          organizationalUnitId: null,
        },
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeMismatch });
    await expect(
      second.transition({
        requestId: record.id,
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVAL_AUDIT_PENDING',
        nowMs: nowMs + 2,
        actorUserId: approver,
        requireDifferentApprover: true,
        expectedScope: record.scope,
        expectedAuditSelection: {
          ...record.auditSelection!,
          organizationalUnitId: 'different-ou',
        },
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeMismatch });

    const approvalExpiresAtMs = nowMs + 300_000;
    const auditPending = await second.transition({
      requestId: record.id,
      expectedStatus: 'PENDING_APPROVAL',
      nextStatus: 'APPROVAL_AUDIT_PENDING',
      nowMs: nowMs + 3,
      actorUserId: approver,
      requireDifferentApprover: true,
      expectedScope: record.scope,
      expectedAuditSelection: record.auditSelection,
      patch: {
        approvedByUserId: approver,
        approvedAt: new Date(nowMs + 3).toISOString(),
        approvedAtMs: nowMs + 3,
        approvalExpiresAtMs,
      },
      nextOpenExpiryMs: approvalExpiresAtMs,
    });
    expect(auditPending.approvedByUserId).toBe(approver);
    const approved = await first.transition({
      requestId: record.id,
      expectedStatus: 'APPROVAL_AUDIT_PENDING',
      nextStatus: 'APPROVED',
      nowMs: nowMs + 4,
      expectedAuditSelection: record.auditSelection,
    });
    expect(approved.status).toBe('APPROVED');
    await expect(second.listOpen(nowMs + 4)).resolves.toMatchObject([
      { id: record.id, status: 'APPROVED' },
    ]);

    await expect(
      second.transition({
        requestId: record.id,
        expectedStatus: 'APPROVED',
        nextStatus: 'GENERATING',
        nowMs: nowMs + 5,
        actorUserId: approver,
        expectedScope: record.scope,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.requestNotOwned });

    const generating = await first.transition({
      requestId: record.id,
      expectedStatus: 'APPROVED',
      nextStatus: 'GENERATING',
      nowMs: nowMs + 5,
      actorUserId: requester,
      expectedScope: record.scope,
      expectedAuditSelection: record.auditSelection,
      releaseActorLock: true,
    });
    expect(generating.status).toBe('GENERATING');
    await expect(
      second.transition({
        requestId: record.id,
        expectedStatus: 'APPROVED',
        nextStatus: 'GENERATING',
        nowMs: nowMs + 6,
        actorUserId: requester,
        expectedScope: record.scope,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.requestAlreadyConsumed });

    const nextRequest = makeRequest(randomUUID(), requester, nowMs + 7);
    requestIds.push(nextRequest.id);
    await expect(second.create(nextRequest)).resolves.toBeUndefined();
  });

  it('rejects state transitions at the expiry boundary', async () => {
    const requester = `expired-${randomUUID()}`;
    const first = storeFor(firstClient);
    const expiresAtMs = Date.now() + 60_000;
    const record = makeRequest(randomUUID(), requester, Date.now(), expiresAtMs);
    requestIds.push(record.id);
    actorIds.push(requester);
    await first.create(record);

    await expect(
      first.transition({
        requestId: record.id,
        expectedStatus: 'PENDING_AUDIT',
        nextStatus: 'PENDING_APPROVAL',
        nowMs: expiresAtMs,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.requestExpired });
  });
});
