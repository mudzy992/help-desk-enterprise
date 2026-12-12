import { configVersioningErrorCodes } from './config-versioning.constants';
import { parseConfigVersioningConfiguration } from './parse-config-versioning-configuration';

/*
 * W3.64 (`BA-config-versioning-12`): the shadow gate is configured, and a
 * configuration that cannot be trusted must fail as "config versioning is disabled"
 * rather than silently fall back to a default nobody chose.
 */

function input(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    allowRollback: true,
    validationEnabled: true,
    blockActivationOnError: true,
    shadowModeEnabled: true,
    shadowRequireAcceptedRun: false,
    shadowMaxMismatchRatio: 0.1,
    shadowMinCoverageRatio: 0,
    scopesCsv: 'settings,routing',
    ...overrides,
  };
}

describe('parseConfigVersioningConfiguration shadow policy (BA-config-versioning-12)', () => {
  it('carries the enforcement flag and the threshold through', () => {
    const parsed = parseConfigVersioningConfiguration(
      input({ shadowRequireAcceptedRun: true, shadowMaxMismatchRatio: 0.25 }),
    );

    expect(parsed.shadowRequireAcceptedRun).toBe(true);
    expect(parsed.shadowMaxMismatchRatio).toBe(0.25);
  });

  it('accepts both ends of the ratio range', () => {
    expect(parseConfigVersioningConfiguration(input({ shadowMaxMismatchRatio: 0 })).shadowMaxMismatchRatio).toBe(0);
    expect(parseConfigVersioningConfiguration(input({ shadowMaxMismatchRatio: 1 })).shadowMaxMismatchRatio).toBe(1);
  });

  it.each([
    ['negative', -0.1],
    ['above one', 1.5],
    ['not a number', '0.1'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('refuses a %s threshold', (_label, value) => {
    expect(() =>
      parseConfigVersioningConfiguration(input({ shadowMaxMismatchRatio: value })),
    ).toThrow(
      expect.objectContaining({ code: configVersioningErrorCodes.disabled }),
    );
  });

  it('refuses a missing enforcement flag', () => {
    expect(() =>
      parseConfigVersioningConfiguration(input({ shadowRequireAcceptedRun: undefined })),
    ).toThrow(
      expect.objectContaining({ code: configVersioningErrorCodes.disabled }),
    );
  });
});
