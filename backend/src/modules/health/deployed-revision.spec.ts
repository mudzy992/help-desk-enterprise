import { readDeployedRevision } from './deployed-revision';

/*
  W2.56 CI contract (`/health` names the build): the probe is the only thing the
  post-merge gate can ask, so its two answers must be unambiguous — `null` for
  "the host said nothing" and never `''`, which would compare as a prefix of every
  commit.
*/
describe('deployed revision (post-merge gate contract)', () => {
  it('prefers SOURCE_COMMIT, the SHA a deploy gate compares against', () => {
    expect(readDeployedRevision({ SOURCE_COMMIT: 'abc1234', APP_VERSION: '1.4.0' }).commit).toBe(
      'abc1234',
    );
  });

  it('falls back to APP_VERSION when the host sets no commit', () => {
    expect(readDeployedRevision({ APP_VERSION: '1.4.0' }).commit).toBe('1.4.0');
  });

  it('reports an empty or blank host value as null, not as an empty string', () => {
    expect(readDeployedRevision({}).commit).toBeNull();
    expect(readDeployedRevision({ SOURCE_COMMIT: '   ', APP_VERSION: '  ' }).commit).toBeNull();
    expect(readDeployedRevision({ SOURCE_COMMIT: '', APP_VERSION: '1.4.0' }).commit).toBe('1.4.0');
  });

  it('trims and caps the value so a stray newline cannot break the comparison', () => {
    const commit = readDeployedRevision({ SOURCE_COMMIT: `  ${'a'.repeat(80)}\n` }).commit;
    expect(commit).toBe('a'.repeat(64));
  });

  it('always names a process start, even when the host sets nothing', () => {
    const { startedAt } = readDeployedRevision({});
    expect(Number.isNaN(Date.parse(startedAt))).toBe(false);
    expect(Date.parse(startedAt)).toBeLessThanOrEqual(Date.now());
  });
});
