export const supportBundleGenerationLimits = {
  /** At most one active generation or download per Redis deployment namespace. */
  maximumConcurrentExports: 1,
  /** Compressed ZIP written under the private temporary directory. */
  maximumArchiveBytes: 64 * 1024 * 1024,
  /** No individual streamed payload may exceed 64 MiB before compression. */
  maximumSourcePartBytes: 64 * 1024 * 1024,
  /** All uncompressed payload streams together are capped at 96 MiB. */
  maximumTotalSourceBytes: 96 * 1024 * 1024,
  /** Includes generation and transfer; timeout aborts the stream and releases the lease. */
  maximumDurationMs: 120_000,
  /** Lease outlives the hard operation deadline and expires after a process crash. */
  concurrencyLeaseTtlMs: 180_000,
  concurrencyLeaseHeartbeatMs: 30_000,
} as const;

export type SupportBundleArchiveLimits = Pick<
  typeof supportBundleGenerationLimits,
  'maximumArchiveBytes' | 'maximumSourcePartBytes' | 'maximumTotalSourceBytes'
>;

export const supportBundleRateLimitPolicy = {
  /** Deployment-wide sliding cooldown between admitted exports. */
  globalCooldownSeconds: 60,
  /** One admitted export per actor per aligned 15-minute window. */
  actorWindowSeconds: 15 * 60,
  /** HMAC identity fields plus one shared overflow field per active actor window. */
  maximumTrackedActorsPerWindow: 10_000,
  redisKeyExpiryGraceSeconds: 2,
} as const;

export type SupportBundleRateLimitPolicy = {
  readonly globalCooldownSeconds: number;
  readonly actorWindowSeconds: number;
  readonly maximumTrackedActorsPerWindow: number;
  readonly redisKeyExpiryGraceSeconds: number;
};

export const supportBundleAdmissionRedisKeys = {
  concurrencyLease: 'support-bundle:admission:v1:active',
  globalRateLimit: 'support-bundle:rate:v1:global',
} as const;

export function supportBundleActorWindowKey(
  windowSeconds: number,
  windowIndex: number,
): string {
  return `support-bundle:rate:v1:actor:${windowSeconds}:${windowIndex}`;
}
