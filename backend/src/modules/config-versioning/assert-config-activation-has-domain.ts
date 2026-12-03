import type { ConfigApplyDomain } from './config-apply-contract';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';

/**
 * W3.29 (`BA-config-versioning-06`): "activate" with nothing to apply is not a
 * success, it is a configuration mistake wearing a success.
 *
 * The effective scope is the intersection of the snapshot's scope and the
 * configured one. If they do not overlap - a snapshot captured for `templates`
 * only, on an installation that manages `settings` and `routing` - the activation
 * would write nothing, flip the previous version to `VALIDATED` and promote a
 * version that describes no change. Refusing is the only honest answer, and the
 * message names both sides so the operator can fix the one that is wrong.
 */
export function assertConfigActivationHasDomain(
  domains: readonly ConfigApplyDomain[],
): void {
  if (domains.length > 0) {
    return;
  }
  throw new ConfigVersioningError(
    configVersioningErrorCodes.validationFailed,
    [
      {
        code: 'NO_DOMAIN_IN_SCOPE',
        path: 'scopes',
        message:
          'The snapshot scope and the configured scope do not overlap, so this activation would write nothing',
      },
    ],
    { domains: [], reason: 'no-domain-in-scope' },
  );
}
