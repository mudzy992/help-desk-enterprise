import { readInstallRerunCliInput } from './install-rerun';

describe('install-rerun CLI input', () => {
  const allowed = { INSTALL_ALLOW_RERUN: 'true' };

  it('refuses to run while the ops switch is off', () => {
    expect(() => readInstallRerunCliInput([], {})).toThrow(/INSTALL_ALLOW_RERUN=true/);
  });

  it('allows a read-only plan without an approval reason', () => {
    expect(readInstallRerunCliInput([], allowed)).toEqual({
      reason: null,
      includeStepMarkers: false,
      dryRun: false,
    });
    expect(readInstallRerunCliInput(['--dry-run'], allowed)).toEqual({
      reason: null,
      includeStepMarkers: false,
      dryRun: true,
    });
  });

  it('validates a supplied reason and rejects a missing flag value', () => {
    expect(() => readInstallRerunCliInput(['--reason', 'ab'], allowed)).toThrow(/Usage:/);
    // `--reason --dry-run` is a missing value, not a reason called „--dry-run“.
    expect(() => readInstallRerunCliInput(['--reason', '--dry-run'], allowed)).toThrow(/Usage:/);
  });

  it('reads the documented local switches and supports an inline reason', () => {
    expect(
      readInstallRerunCliInput(
        ['--reason=Demo paketa', '--include-step-markers', '--dry-run'],
        allowed,
      ),
    ).toEqual({
      reason: 'Demo paketa',
      includeStepMarkers: true,
      dryRun: true,
    });
  });
});
