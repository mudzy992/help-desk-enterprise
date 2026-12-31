import { parseSupportBundleConfiguration } from './parse-support-bundle-configuration';
import { observabilityErrorCodes } from './observability.constants';

const validConfiguration = {
  supportBundleEnabled: true,
  includeConfigSnapshot: true,
  includeRecentLogs: true,
  includeAuditExport: true,
};

describe('parseSupportBundleConfiguration', () => {
  it('accepts the default numeric recent-log window', () => {
    expect(
      parseSupportBundleConfiguration({
        ...validConfiguration,
        includeAuditExport: false,
        recentLogsMinutes: 60,
      }),
    ).toMatchObject({
      supportBundleEnabled: true,
      includeAuditExport: false,
      recentLogsMinutes: 60,
    });
  });

  it('accepts the 24-hour maximum recent-log window', () => {
    expect(
      parseSupportBundleConfiguration({
        ...validConfiguration,
        recentLogsMinutes: 24 * 60,
      }).recentLogsMinutes,
    ).toBe(24 * 60);
  });

  it.each([0, -1, 24 * 60 + 1, Number.MAX_SAFE_INTEGER])(
    'rejects recentLogsMinutes outside the 24-hour bound (%s)',
    (recentLogsMinutes) => {
      expect(() =>
        parseSupportBundleConfiguration({
          ...validConfiguration,
          recentLogsMinutes,
        }),
      ).toThrow(observabilityErrorCodes.invalidConfiguration);
    },
  );
});
