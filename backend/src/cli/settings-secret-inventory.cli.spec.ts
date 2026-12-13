import { auditLogActions, auditLogEntityTypes } from '../modules/audit-log/audit-log.constants';
import { prepareAuditEntry } from '../modules/audit-log/audit-event-policy';
import {
  main,
  parseSettingsSecretInventoryArgs,
  repairAuditMetadata,
} from './settings-secret-inventory';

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

  /*
    Live run 2026-10-29 (the operator's own stack): the repair wrote and verified all
    five rows, then died with
    `AUDIT_METADATA_FIELD_NOT_ALLOWED:security.settings_secrets.reencrypted:keyId`.
    A secret rewrite without an audit entry is not acceptable, and a re-run has
    nothing left to repair — so the metadata and the action schema are checked here,
    against the real policy, instead of by hand.
  */
  it('every field the repair records is allowed by the audit action schema', () => {
    const metadata = repairAuditMetadata({
      inventory: { keyId: 'b32d995169d9', keySource: 'mfa-derived' },
      repair: {
        repaired: ['private.auth.adBindPassword'],
        verified: 1,
        skippedConcurrentChange: [],
        failed: [],
        untouched: [],
      },
      reason: 'W3.24 backfill',
    });

    const prepared = prepareAuditEntry({
      action: auditLogActions.securitySettingsSecretsReencrypted,
      entityType: auditLogEntityTypes.securityKey,
      entityId: 'SETTINGS_ENCRYPTION_KEY',
      actorUserId: null,
      metadata: metadata as never,
    });

    expect(Object.keys(prepared.metadata as Record<string, unknown>).sort()).toEqual(
      ['concurrentSkip', 'failed', 'keyId', 'keySource', 'reason', 'reencrypted', 'untouched', 'verified', 'via'],
    );
    // The key id is a fingerprint, not key material: nothing in the entry can be
    // turned back into a secret.
    expect(JSON.stringify(prepared.metadata)).not.toContain('enc:v1:');
  });
});
