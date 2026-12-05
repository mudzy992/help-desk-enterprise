import type { Prisma } from '../../generated/prisma/client';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';

/**
 * W3.69 (`BA-config-versioning-17`): the invalidation a configuration apply commits.
 *
 * An activation applies a whole estate - settings, routing, SLA, catalog, forms and
 * templates - and every API instance keeps configuration in process: the shared
 * `AppSetting` listing (5 s TTL), the OU catalogue and the actor-group catalogue. Until
 * this package the apply dropped those caches on **its own** instance in a `finally`
 * block and told nobody, so another replica served the pre-activation settings for the
 * rest of its TTL and never learned that routing or SLA had changed at all. There was
 * no durable record that a notice was owed, so a restart between commit and publish
 * (there was no publish) lost it silently.
 *
 * The intent is now a row: the apply schedules `configuration.apply` in the **same
 * transaction** that writes the configuration, which is what makes it survive a restart,
 * a broker outage and a that-instance-was-draining-the-shard moment. The revision is the
 * monotonic `ConfigRevision` counter (`settings-revision.ts`), bumped inside the same
 * transaction, so a delivery can always compare "what the database says now" with "what
 * I was told" instead of trusting the payload.
 *
 * `CacheInvalidationService` owns the topic (`cache.invalidate.*`), the dedupe and the
 * retry/backoff; this module only names the namespace and the key.
 */
export const configurationInvalidationNamespace = 'configuration.apply';

/**
 * One key for "the configuration changed". The outbox dedupe key is
 * `revision:sha256(key)`, so two activations produce two deliveries and a retry of the
 * same activation produces one.
 */
export const configurationInvalidationKey = 'applied';

export function scheduleConfigurationInvalidation(
  transaction: Prisma.TransactionClient,
  input: {
    /**
     * Absent in tests, scripts and the CLI (which build the writers without a Nest
     * container). Absent means "no durable notice from this caller", never a failed
     * apply - the same contract the group writers use (`W2.43`).
     */
    readonly cacheInvalidation?: Pick<CacheInvalidationService, 'schedule'>;
    /** `ConfigRevision` as committed by the same transaction. */
    readonly revision: number;
    /** Domains the apply wrote; recorded in the log line, not in the key. */
    readonly domains: readonly string[];
  },
): Promise<{ readonly scheduled: boolean }> {
  if (input.cacheInvalidation === undefined) {
    return Promise.resolve({ scheduled: false });
  }
  return input.cacheInvalidation
    .schedule(transaction, {
      namespace: configurationInvalidationNamespace,
      key: configurationInvalidationKey,
      revision: input.revision,
    })
    .then(() => ({ scheduled: true }));
}
