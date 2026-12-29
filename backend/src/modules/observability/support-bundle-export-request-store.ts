import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  globalHttpRateLimitTokens,
  type GlobalHttpRateLimitConfiguration,
} from '../../common/global-http-policy/global-http-rate-limit.configuration';
import { redisTokens } from '../../common/redis/redis.tokens';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import {
  supportBundleExportPolicy,
  type SupportBundleExportStatus,
} from './support-bundle-export-policy';
import type { SupportBundleExportRequestRecord } from './support-bundle-export-request.types';
import {
  isCanonicalSupportBundleAuditSelection,
  type SupportBundleAuditSelection,
} from './support-bundle-audit-policy';

export const supportBundleExportRequestRedisKeys = Object.freeze({
  openIndex: 'support-bundle:approval:v1:open',
  requestPrefix: 'support-bundle:approval:v1:request:',
  actorPrefix: 'support-bundle:approval:v1:actor:',
});

const actorHmacDomain = 'help-desk-enterprise:support-bundle-approval:v1\0';
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const createRequestScript = [
  'local now = tonumber(ARGV[1])',
  'local expires_at = tonumber(ARGV[2])',
  'local max_open = tonumber(ARGV[3])',
  'local retention_ms = tonumber(ARGV[4])',
  'local request_id = ARGV[5]',
  'redis.call(\'ZREMRANGEBYSCORE\', KEYS[2], \'-inf\', now)',
  'if redis.call(\'EXISTS\', KEYS[3]) == 1 then return -1 end',
  'if redis.call(\'ZCARD\', KEYS[2]) >= max_open then return -2 end',
  'redis.call(\'SET\', KEYS[1], ARGV[6], \'PX\', retention_ms)',
  'redis.call(\'ZADD\', KEYS[2], expires_at, request_id)',
  'redis.call(\'PEXPIRE\', KEYS[2], retention_ms)',
  'redis.call(\'SET\', KEYS[3], request_id, \'PX\', math.max(1, expires_at - now))',
  'return 1',
].join('\n');

const transitionRequestScript = [
  'local raw = redis.call(\'GET\', KEYS[1])',
  'if not raw then return {-1, \'\'} end',
  'local request = cjson.decode(raw)',
  'local now = tonumber(ARGV[1])',
  'if request.status ~= ARGV[2] then return {-2, raw} end',
  'if ARGV[2] ~= \'GENERATING\' then',
  '  local valid_until = tonumber(request.expiresAtMs)',
  '  if (ARGV[2] == \'APPROVED\' or ARGV[2] == \'APPROVAL_AUDIT_PENDING\') and request.approvalExpiresAtMs then',
  '    valid_until = math.min(valid_until, tonumber(request.approvalExpiresAtMs))',
  '  end',
  '  if valid_until <= now then return {-3, raw} end',
  'end',
  'if ARGV[5] ~= \'\' and request.requestedByUserId ~= ARGV[5] then return {-4, raw} end',
  'if ARGV[6] ~= \'\' and request.requestedByUserId == ARGV[6] then return {-5, raw} end',
  'if ARGV[7] ~= \'\' and cjson.encode(request.scope) ~= ARGV[7] then return {-6, raw} end',
  'if ARGV[12] ~= \'\' then',
  '  local selection = request.auditSelection',
  '  if ARGV[12] == \'null\' then',
  '    if selection ~= nil and selection ~= cjson.null then return {-7, raw} end',
  '  elseif type(selection) ~= \'table\' then',
  '    return {-7, raw}',
  '  else',
  '    local selection_keys = 0',
  '    for key, _ in pairs(selection) do',
  '      if key ~= \'fromDate\' and key ~= \'throughDate\' and key ~= \'organizationalUnitId\' then return {-7, raw} end',
  '      selection_keys = selection_keys + 1',
  '    end',
  '    local selected_ou = selection.organizationalUnitId',
  '    if selected_ou == cjson.null then selected_ou = \'\' end',
  '    if selection_keys ~= 3 or type(selection.fromDate) ~= \'string\' or type(selection.throughDate) ~= \'string\' or (selection.organizationalUnitId ~= cjson.null and type(selection.organizationalUnitId) ~= \'string\') or selection.organizationalUnitId == \'\' or selection.fromDate ~= ARGV[13] or selection.throughDate ~= ARGV[14] or selected_ou ~= ARGV[15] then return {-7, raw} end',
  '  end',
  'end',
  'local patch = cjson.decode(ARGV[8])',
  'for key, value in pairs(patch) do request[key] = value end',
  'request.status = ARGV[3]',
  'local updated = cjson.encode(request)',
  'redis.call(\'SET\', KEYS[1], updated, \'PX\', tonumber(ARGV[11]))',
  'local next_score = tonumber(ARGV[9])',
  'if next_score > 0 then',
  '  redis.call(\'ZADD\', KEYS[2], next_score, ARGV[4])',
  '  redis.call(\'PEXPIRE\', KEYS[2], tonumber(ARGV[11]))',
  '  redis.call(\'PEXPIRE\', KEYS[3], math.max(1, next_score - now))',
  'elseif ARGV[10] == \'1\' then',
  '  redis.call(\'ZREM\', KEYS[2], ARGV[4])',
  '  redis.call(\'DEL\', KEYS[3])',
  'end',
  'return {1, updated}',
].join('\n');

/**
 * Shared, TTL-bound approval state. Redis failure always denies a request; the
 * intermediate audit-pending states ensure a missing audit write can never
 * produce an approvable or downloadable capability.
 */
@Injectable()
export class SupportBundleExportRequestStore {
  constructor(
    @Inject(redisTokens.client)
    private readonly redis: Pick<Redis, 'eval' | 'get' | 'zrangebyscore' | 'zrem'>,
    @Inject(globalHttpRateLimitTokens.configuration)
    private readonly configuration: GlobalHttpRateLimitConfiguration,
  ) {}

  async create(
    request: SupportBundleExportRequestRecord,
  ): Promise<void> {
    const actorKey = this.actorKey(request.requestedByUserId);
    const nowMs = request.createdAtMs;
    let raw: unknown;
    try {
      raw = await this.redis.eval(
        createRequestScript,
        3,
        this.requestKey(request.id),
        supportBundleExportRequestRedisKeys.openIndex,
        actorKey,
        String(nowMs),
        String(request.expiresAtMs),
        String(supportBundleExportPolicy.maximumOpenRequests),
        String(supportBundleExportPolicy.recordRetentionMs),
        request.id,
        JSON.stringify(request),
      );
    } catch {
      throw new ObservabilityError(
        observabilityErrorCodes.requestStorageUnavailable,
      );
    }
    if (Number(raw) === 1) return;
    if (Number(raw) === -1) {
      throw new ObservabilityError(observabilityErrorCodes.requestPending);
    }
    if (Number(raw) === -2) {
      throw new ObservabilityError(observabilityErrorCodes.approvalCapacity);
    }
    throw new ObservabilityError(
      observabilityErrorCodes.requestStorageUnavailable,
    );
  }

  async get(requestId: string): Promise<SupportBundleExportRequestRecord | null> {
    if (!requestIdPattern.test(requestId)) return null;
    let raw: string | null;
    try {
      raw = await this.redis.get(this.requestKey(requestId));
    } catch {
      throw new ObservabilityError(
        observabilityErrorCodes.requestStorageUnavailable,
      );
    }
    return raw === null ? null : parseRequest(raw);
  }

  async listOpen(nowMs = Date.now()): Promise<readonly SupportBundleExportRequestRecord[]> {
    let ids: string[];
    try {
      ids = await this.redis.zrangebyscore(
        supportBundleExportRequestRedisKeys.openIndex,
        String(nowMs),
        '+inf',
        'LIMIT',
        '0',
        String(supportBundleExportPolicy.maximumListedRequests),
      );
    } catch {
      throw new ObservabilityError(
        observabilityErrorCodes.requestStorageUnavailable,
      );
    }

    const records: SupportBundleExportRequestRecord[] = [];
    const missing: string[] = [];
    await Promise.all(
      ids.map(async (id) => {
        const request = await this.get(id);
        if (request === null) {
          missing.push(id);
          return;
        }
        const currentExpiry =
          request.status === 'APPROVED' ||
          request.status === 'APPROVAL_AUDIT_PENDING'
            ? Math.min(
                request.expiresAtMs,
                request.approvalExpiresAtMs ?? request.expiresAtMs,
              )
            : request.expiresAtMs;
        if (
          (request.status === 'PENDING_APPROVAL' ||
            request.status === 'APPROVED') &&
          currentExpiry > nowMs
        ) {
          records.push(request);
        } else if (currentExpiry <= nowMs) {
          missing.push(id);
        }
      }),
    );
    if (missing.length > 0) {
      try {
        await this.redis.zrem(
          supportBundleExportRequestRedisKeys.openIndex,
          ...missing,
        );
      } catch {
        throw new ObservabilityError(
          observabilityErrorCodes.requestStorageUnavailable,
        );
      }
    }
    return records.sort((left, right) => right.createdAtMs - left.createdAtMs);
  }

  async transition(input: {
    readonly requestId: string;
    readonly expectedStatus: SupportBundleExportStatus;
    readonly nextStatus: SupportBundleExportStatus;
    readonly nowMs: number;
    readonly actorUserId?: string;
    readonly requireDifferentApprover?: boolean;
    readonly expectedScope?: readonly string[];
    readonly expectedAuditSelection?: SupportBundleAuditSelection | null;
    readonly patch?: Readonly<Record<string, string | number | readonly string[]>>;
    readonly nextOpenExpiryMs?: number;
    readonly releaseActorLock?: boolean;
  }): Promise<SupportBundleExportRequestRecord> {
    if (!requestIdPattern.test(input.requestId)) {
      throw new ObservabilityError(observabilityErrorCodes.requestNotFound);
    }
    const existing = await this.get(input.requestId);
    if (existing === null) {
      throw new ObservabilityError(observabilityErrorCodes.requestNotFound);
    }
    const actorKey = this.actorKey(existing.requestedByUserId);
    const actorMustOwnRequest =
      input.expectedStatus === 'APPROVED' && input.actorUserId !== undefined;
    let raw: unknown;
    try {
      raw = await this.redis.eval(
        transitionRequestScript,
        3,
        this.requestKey(input.requestId),
        supportBundleExportRequestRedisKeys.openIndex,
        actorKey,
        String(input.nowMs),
        input.expectedStatus,
        input.nextStatus,
        input.requestId,
        actorMustOwnRequest ? input.actorUserId! : '',
        input.requireDifferentApprover ? input.actorUserId ?? '' : '',
        input.expectedScope === undefined ? '' : JSON.stringify(input.expectedScope),
        JSON.stringify(input.patch ?? {}),
        String(input.nextOpenExpiryMs ?? 0),
        input.releaseActorLock === true ? '1' : '0',
        String(supportBundleExportPolicy.recordRetentionMs),
        input.expectedAuditSelection === undefined
          ? ''
          : input.expectedAuditSelection === null
            ? 'null'
            : 'object',
        input.expectedAuditSelection?.fromDate ?? '',
        input.expectedAuditSelection?.throughDate ?? '',
        input.expectedAuditSelection?.organizationalUnitId ?? '',
      );
    } catch {
      throw new ObservabilityError(
        observabilityErrorCodes.requestStorageUnavailable,
      );
    }

    if (!Array.isArray(raw) || raw.length < 2) {
      throw new ObservabilityError(
        observabilityErrorCodes.requestStorageUnavailable,
      );
    }
    const code = Number(raw[0]);
    if (code === 1 && typeof raw[1] === 'string') return parseRequest(raw[1]);
    if (code === -1) {
      throw new ObservabilityError(observabilityErrorCodes.requestNotFound);
    }
    if (code === -2) {
      throw new ObservabilityError(observabilityErrorCodes.requestAlreadyConsumed);
    }
    if (code === -3) {
      throw new ObservabilityError(observabilityErrorCodes.requestExpired);
    }
    if (code === -4) {
      throw new ObservabilityError(observabilityErrorCodes.requestNotOwned);
    }
    if (code === -5) {
      throw new ObservabilityError(observabilityErrorCodes.approverMustDiffer);
    }
    if (code === -6 || code === -7) {
      throw new ObservabilityError(observabilityErrorCodes.scopeMismatch);
    }
    throw new ObservabilityError(
      observabilityErrorCodes.requestStorageUnavailable,
    );
  }

  private requestKey(requestId: string): string {
    return `${supportBundleExportRequestRedisKeys.requestPrefix}${requestId}`;
  }

  private actorKey(actorUserId: string): string {
    const keySecret = this.configuration.keySecret;
    if (keySecret === null || actorUserId.length === 0) {
      throw new ObservabilityError(
        observabilityErrorCodes.requestStorageUnavailable,
      );
    }
    const fingerprint = createHmac('sha256', keySecret)
      .update(actorHmacDomain)
      .update(actorUserId)
      .digest('hex');
    return `${supportBundleExportRequestRedisKeys.actorPrefix}${fingerprint}`;
  }
}

function parseRequest(raw: string): SupportBundleExportRequestRecord {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRequestRecord(value)) throw new Error('invalid request record');
    return {
      ...value,
      auditSelection: value.auditSelection ?? null,
    };
  } catch {
    throw new ObservabilityError(
      observabilityErrorCodes.requestStorageUnavailable,
    );
  }
}

function isRequestRecord(
  value: unknown,
): value is SupportBundleExportRequestRecord {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === 'string' &&
    requestIdPattern.test(row.id) &&
    typeof row.status === 'string' &&
    ['PENDING_AUDIT', 'PENDING_APPROVAL', 'APPROVAL_AUDIT_PENDING', 'APPROVED', 'GENERATING', 'COMPLETED', 'FAILED'].includes(row.status) &&
    typeof row.requestedByUserId === 'string' &&
    typeof row.reason === 'string' &&
    Array.isArray(row.scope) &&
    row.scope.every((entry) => entry === 'configuration' || entry === 'audit' || entry === 'recent-logs') &&
    (row.auditSelection === undefined ||
      row.auditSelection === null ||
      isCanonicalSupportBundleAuditSelection(row.auditSelection)) &&
    (row.scope.includes('audit')
      ? row.auditSelection !== null &&
        row.auditSelection !== undefined &&
        isCanonicalSupportBundleAuditSelection(row.auditSelection)
      : row.auditSelection === undefined || row.auditSelection === null) &&
    typeof row.createdAt === 'string' &&
    typeof row.createdAtMs === 'number' &&
    Number.isSafeInteger(row.createdAtMs) &&
    typeof row.expiresAtMs === 'number' &&
    Number.isSafeInteger(row.expiresAtMs) &&
    (row.approvedByUserId === undefined || typeof row.approvedByUserId === 'string') &&
    (row.approvedAt === undefined || typeof row.approvedAt === 'string') &&
    (row.approvedAtMs === undefined || Number.isSafeInteger(row.approvedAtMs)) &&
    (row.approvalExpiresAtMs === undefined || Number.isSafeInteger(row.approvalExpiresAtMs)) &&
    (row.completedAt === undefined || typeof row.completedAt === 'string') &&
    (row.completedAtMs === undefined || Number.isSafeInteger(row.completedAtMs))
  );
}
