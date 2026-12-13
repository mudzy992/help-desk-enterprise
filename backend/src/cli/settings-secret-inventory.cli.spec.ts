import { main, parseSettingsSecretInventoryArgs } from './settings-secret-inventory';

/**
 * W3.94 (`BA-settings-12`): the CLI's guard rails are part of the answer — a
 * repair run with the wrong key is the one way this operation can break a working
 * installation, so `--apply` is not accepted without the key id it must match and
 * a reason for the audit entry.
 */
describe('settings-secret-inventory CLI', () => {
  it('runs read-only with no arguments', () => {
    expect(parseSettingsSecretInventoryArgs([])).toEqual({
      apply: false,
      confirmKeyId: null,
      reason: null,
      allowDevelopmentKey: false,
    });
  });

  it('refuses --apply without the key id and a reason', () => {
    expect(parseSettingsSecretInventoryArgs(['--apply'])).toBeNull();
    expect(
      parseSettingsSecretInventoryArgs(['--apply', '--confirm-key-id', 'abcdef123456']),
    ).toBeNull();
    expect(
      parseSettingsSecretInventoryArgs([
        '--apply',
        '--confirm-key-id',
        'abcdef123456',
        '--reason',
        '   ',
      ]),
    ).toBeNull();
    expect(
      parseSettingsSecretInventoryArgs([
        '--apply',
        '--confirm-key-id',
        'abcdef123456',
        '--reason',
        'rotation of the LDAPS bind row',
      ]),
    ).toEqual({
      apply: true,
      confirmKeyId: 'abcdef123456',
      reason: 'rotation of the LDAPS bind row',
      allowDevelopmentKey: false,
    });
  });

  it('accepts the development-key acknowledgement only together with --apply', () => {
    expect(parseSettingsSecretInventoryArgs(['--allow-development-key'])).toBeNull();
    expect(
      parseSettingsSecretInventoryArgs([
        '--apply',
        '--confirm-key-id',
        'abcdef123456',
        '--reason',
        'demo stack without an explicit key',
        '--allow-development-key',
      ]),
    ).toMatchObject({ apply: true, allowDevelopmentKey: true });
  });

  it('rejects a confirm-key-id or reason in a dry run instead of ignoring it', () => {
    expect(
      parseSettingsSecretInventoryArgs(['--confirm-key-id', 'abcdef123456']),
    ).toBeNull();
  });

  it('exits 2 on an unknown argument, before opening a database', async () => {
    /*
      The regression this catches (CI, 2026-10-29): an unknown flag used to be
      ignored, so the command instead ran a real dry run — and in a job that has
      `DATABASE_URL` set it tried to connect. The URL here is deliberately
      unreachable, so accepting `--bogus` fails the test instead of passing
      quietly.
    */
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/nothing';
    const errors: string[] = [];
    const spy = jest.spyOn(console, 'error').mockImplementation((line: string) => {
      errors.push(line);
    });
    try {
      await expect(main(['--bogus'])).resolves.toBe(2);
      expect(errors.join('\n')).toContain('Usage:');
    } finally {
      spy.mockRestore();
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  it('exits 2 without DATABASE_URL, and says so', async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    const errors: string[] = [];
    const spy = jest.spyOn(console, 'error').mockImplementation((line: string) => {
      errors.push(line);
    });
    try {
      await expect(main([])).resolves.toBe(2);
      expect(errors.join('\n')).toContain('DATABASE_URL');
    } finally {
      spy.mockRestore();
      if (previous !== undefined) process.env.DATABASE_URL = previous;
    }
  });
});
