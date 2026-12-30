import { createHmac } from 'node:crypto';
import {
  defaultGlobalHttpRateLimitConfiguration,
} from '../../common/global-http-policy/global-http-rate-limit.configuration';
import { supportBundleExportRequestRedisKeys, SupportBundleExportRequestStore } from './support-bundle-export-request-store';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import { supportBundleExportPolicy } from './support-bundle-export-policy';
import type { SupportBundleExportRequestRecord } from './support-bundle-export-request.types';

const secret = Buffer.alloc(32, 0x72);
const requestId = '421e8b0a-8c50-41d4-a840-79f9cdd1f421';
const request = (): SupportBundleExportRequestRecord => ({
  id: requestId,
  status: 'PENDING_AUDIT',
  requestedByUserId: 'requester-1',
  reason: 'Investigate a production outage',
  scope: ['audit', 'configuration'],
  auditSelection: {
    fromDate: '2026-10-01',
    throughDate: '2026-10-29',
    organizationalUnitId: null,
  },
  createdAt: '2026-10-29T00:00:00.000Z',
  createdAtMs: 1_798_200_000_000,
  expiresAtMs: 1_798_200_600_000,
});

function createStore(overrides: {
  readonly eval?: jest.Mock;
  readonly get?: jest.Mock;
  readonly zrangebyscore?: jest.Mock;
  readonly zrem?: jest.Mock;
} = {}) {
  const redis = {
    eval: overrides.eval ?? jest.fn(),
    get: overrides.get ?? jest.fn(),
    zrangebyscore: overrides.zrangebyscore ?? jest.fn(),
    zrem: overrides.zrem ?? jest.fn(),
  };
  const configuration = {
    ...defaultGlobalHttpRateLimitConfiguration,
    keySecret: secret,
  };
  return {
    store: new SupportBundleExportRequestStore(redis as never, configuration),
    redis,
  };
}

function actorKey(actorUserId: string): string {
  const digest = createHmac('sha256', secret)
    .update('help-desk-enterprise:support-bundle-approval:v1\0')
    .update(actorUserId)
    .digest('hex');
  return `${supportBundleExportRequestRedisKeys.actorPrefix}${digest}`;
}

describe('SupportBundleExportRequestStore', () => {
  it('creates a TTL-bound record and HMACs the requester lock key', async () => {
    const evalMock = jest.fn().mockResolvedValue(1);
    const { store, redis } = createStore({ eval: evalMock });

    await store.create(request());

    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('ZREMRANGEBYSCORE'),
      3,
      `${supportBundleExportRequestRedisKeys.requestPrefix}${requestId}`,
      supportBundleExportRequestRedisKeys.openIndex,
      actorKey('requester-1'),
      String(request().createdAtMs),
      String(request().expiresAtMs),
      String(supportBundleExportPolicy.maximumOpenRequests),
      String(supportBundleExportPolicy.recordRetentionMs),
      requestId,
      JSON.stringify(request()),
    );
  });

  it.each([
    [-1, observabilityErrorCodes.requestPending],
    [-2, observabilityErrorCodes.approvalCapacity],
  ])('maps create admission result %i to a fail-closed error', async (result, code) => {
    const { store } = createStore({ eval: jest.fn().mockResolvedValue(result) });
    await expect(store.create(request())).rejects.toMatchObject({ code });
  });

  it('fails closed when Redis is unavailable', async () => {
    const { store } = createStore({ eval: jest.fn().mockRejectedValue(new Error('offline')) });
    await expect(store.create(request())).rejects.toMatchObject({
      code: observabilityErrorCodes.requestStorageUnavailable,
    });
  });

  it('ignores malformed ids and rejects corrupt Redis records', async () => {
    const get = jest.fn().mockResolvedValue('{not-json');
    const { store, redis } = createStore({ get });
    await expect(store.get('not-a-uuid')).resolves.toBeNull();
    expect(redis.get).not.toHaveBeenCalled();
    await expect(store.get(requestId)).rejects.toMatchObject({
      code: observabilityErrorCodes.requestStorageUnavailable,
    });
  });

  it('reads interrupted terminal state from the bounded Redis request record', async () => {
    const interrupted = { ...request(), status: 'INTERRUPTED' as const };
    const { store } = createStore({ get: jest.fn().mockResolvedValue(JSON.stringify(interrupted)) });

    await expect(store.get(requestId)).resolves.toEqual(interrupted);
  });

  it('atomically binds approval to a different actor and the exact scope', async () => {
    const approved = {
      ...request(),
      status: 'APPROVAL_AUDIT_PENDING',
      approvedByUserId: 'approver-2',
      approvalExpiresAtMs: request().createdAtMs + 300_000,
    };
    const evalMock = jest.fn().mockResolvedValue([1, JSON.stringify(approved)]);
    const { store, redis } = createStore({
      eval: evalMock,
      get: jest.fn().mockResolvedValue(JSON.stringify(request())),
    });

    await expect(
      store.transition({
        requestId,
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVAL_AUDIT_PENDING',
        nowMs: request().createdAtMs + 1_000,
        actorUserId: 'approver-2',
        requireDifferentApprover: true,
        expectedScope: ['audit', 'configuration'],
        expectedAuditSelection: request().auditSelection,
        patch: {
          approvedByUserId: 'approver-2',
          approvalExpiresAtMs: approved.approvalExpiresAtMs,
        },
        nextOpenExpiryMs: approved.approvalExpiresAtMs,
      }),
    ).resolves.toEqual(approved);

    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('request.requestedByUserId == ARGV[6]'),
      3,
      `${supportBundleExportRequestRedisKeys.requestPrefix}${requestId}`,
      supportBundleExportRequestRedisKeys.openIndex,
      actorKey('requester-1'),
      String(request().createdAtMs + 1_000),
      'PENDING_APPROVAL',
      'APPROVAL_AUDIT_PENDING',
      requestId,
      '',
      'approver-2',
      JSON.stringify(['audit', 'configuration']),
      JSON.stringify({
        approvedByUserId: 'approver-2',
        approvalExpiresAtMs: approved.approvalExpiresAtMs,
      }),
      String(approved.approvalExpiresAtMs),
      '0',
      String(supportBundleExportPolicy.recordRetentionMs),
      'object',
      '2026-10-01',
      '2026-10-29',
      '',
    );
  });

  it.each([
    [-3, observabilityErrorCodes.requestExpired],
    [-4, observabilityErrorCodes.requestNotOwned],
    [-5, observabilityErrorCodes.approverMustDiffer],
    [-6, observabilityErrorCodes.scopeMismatch],
    [-7, observabilityErrorCodes.scopeMismatch],
  ])('maps atomic transition result %i to a fail-closed error', async (result, code) => {
    const { store } = createStore({
      eval: jest.fn().mockResolvedValue([result, JSON.stringify(request())]),
      get: jest.fn().mockResolvedValue(JSON.stringify(request())),
    });
    await expect(
      store.transition({
        requestId,
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVED',
        nowMs: request().createdAtMs,
      }),
    ).rejects.toMatchObject({ code });
  });

  it('lists only non-expired pending and approved records', async () => {
    const listed = {
      ...request(),
      status: 'PENDING_APPROVAL',
    };
    const nowMs = request().createdAtMs + 1;
    const { store, redis } = createStore({
      zrangebyscore: jest.fn().mockResolvedValue([requestId]),
      get: jest.fn().mockResolvedValue(JSON.stringify(listed)),
      zrem: jest.fn().mockResolvedValue(0),
    });

    await expect(store.listOpen(nowMs)).resolves.toEqual([listed]);
    expect(redis.zrangebyscore).toHaveBeenCalledWith(
      supportBundleExportRequestRedisKeys.openIndex,
      String(nowMs),
      '+inf',
      'LIMIT',
      '0',
      String(supportBundleExportPolicy.maximumListedRequests),
    );
    expect(redis.zrem).not.toHaveBeenCalled();
  });

  it('does not reveal request state through malformed transition ids', async () => {
    const { store, redis } = createStore();
    await expect(
      store.transition({
        requestId: 'bad-id',
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVED',
        nowMs: Date.now(),
      }),
    ).rejects.toBeInstanceOf(ObservabilityError);
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });
});
