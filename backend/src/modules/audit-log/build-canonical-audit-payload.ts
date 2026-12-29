import type { JsonValue } from '../change-log/change-log.types';

/**
 * Paket 2.6 (§6.5): version 1 hashes the metadata itself; version 2 hashes the
 * SHA-256 digest of the canonical metadata. With v2 the metadata can later be
 * redacted (anonymization) while the chain stays fully verifiable.
 */
export const auditHashVersions = { v1: 1, v2: 2, v3: 3, v4: 4, v5: 5, v6: 6 } as const;
export type AuditHashVersion = (typeof auditHashVersions)[keyof typeof auditHashVersions];

const supportedAuditHashVersions = new Set<AuditHashVersion>(Object.values(auditHashVersions));

export function isSupportedAuditHashVersion(version: number): version is AuditHashVersion {
  return supportedAuditHashVersions.has(version as AuditHashVersion);
}

export function buildCanonicalAuditPayload(input: {
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly metadata: JsonValue;
  readonly actorUserId: string | null;
  readonly previousHash: string;
  readonly requestId?: string | null;
  readonly organizationalUnitId?: string | null;
  readonly hashVersion?: AuditHashVersion;
  readonly metadataDigest?: string | null;
  readonly hashAlgorithm?: string;
  readonly rowId?: string;
  readonly createdAt?: Date;
  readonly redactedAt?: Date | null;
  readonly chainPartition?: string;
  readonly actionSchemaVersion?: number;
}): JsonValue {
  const content: Record<string, JsonValue> =
    input.hashVersion === auditHashVersions.v6
      ? {
          hashVersion: auditHashVersions.v6,
          hashAlgorithm: input.hashAlgorithm ?? '',
          metadataDigest: input.metadataDigest ?? '',
          rowId: input.rowId ?? '',
          createdAt: input.createdAt?.toISOString() ?? '',
          redactedAt: input.redactedAt?.toISOString() ?? null,
          chainPartition: input.chainPartition ?? '',
          actionSchemaVersion: input.actionSchemaVersion ?? 0,
        }
      : input.hashVersion === auditHashVersions.v5
        ? {
            hashVersion: auditHashVersions.v5,
            hashAlgorithm: input.hashAlgorithm ?? '',
            metadataDigest: input.metadataDigest ?? '',
            rowId: input.rowId ?? '',
            createdAt: input.createdAt?.toISOString() ?? '',
            redactedAt: input.redactedAt?.toISOString() ?? null,
            chainPartition: input.chainPartition ?? '',
          }
        : input.hashVersion === auditHashVersions.v4
          ? {
              hashVersion: auditHashVersions.v4,
              hashAlgorithm: input.hashAlgorithm ?? '',
              metadataDigest: input.metadataDigest ?? '',
              rowId: input.rowId ?? '',
              createdAt: input.createdAt?.toISOString() ?? '',
              redactedAt: input.redactedAt?.toISOString() ?? null,
            }
          : input.hashVersion === auditHashVersions.v3
            ? {
                hashVersion: auditHashVersions.v3,
                hashAlgorithm: input.hashAlgorithm ?? '',
                metadataDigest: input.metadataDigest ?? '',
              }
            : input.hashVersion === auditHashVersions.v2
              ? { hashVersion: auditHashVersions.v2, metadataDigest: input.metadataDigest ?? '' }
              : { metadata: input.metadata };
  return {
    action: input.action,
    actorUserId: input.actorUserId,
    entityId: input.entityId,
    entityType: input.entityType,
    ...content,
    previousHash: input.previousHash,
    ...(isPresent(input.requestId) ? { requestId: input.requestId } : {}),
    ...(isPresent(input.organizationalUnitId)
      ? { organizationalUnitId: input.organizationalUnitId }
      : {}),
  };
}

function isPresent(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}
