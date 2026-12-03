import { assertConfigActivationHasDomain } from './assert-config-activation-has-domain';

/*
 * W3.29 (`BA-config-versioning-06`): an activation with nothing to apply is a
 * configuration mistake, not a success - it would flip the previous version and
 * promote a version that describes no change.
 */
describe('assertConfigActivationHasDomain', () => {
  it('accepts any non-empty domain set', () => {
    expect(() => assertConfigActivationHasDomain(['settings'])).not.toThrow();
  });

  it('refuses an empty set and names the reason', () => {
    expect(() => assertConfigActivationHasDomain([])).toThrow(
      expect.objectContaining({
        code: 'CONFIG_VALIDATION_FAILED',
        details: [
          expect.objectContaining({ code: 'NO_DOMAIN_IN_SCOPE', path: 'scopes' }),
        ],
        context: { domains: [], reason: 'no-domain-in-scope' },
      }),
    );
  });
});
