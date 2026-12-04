import {
  configPackageExpiresAt,
  configPackageImportBlockerCodes,
  configPackageImportBlockers,
  evaluateConfigPackageImportGate,
  readAllowedSourceEnvironments,
  readMaxAgeDays,
} from './config-package-import-policy';
import { configVersioningErrorCodes } from '../config-versioning.constants';

/*
 * W3.65 (`BA-config-versioning-13`): "import" was a permission, not a policy.
 *
 * Nothing asked where the package came from, how old it was, whether its signature was
 * produced by a key this installation trusts, or whether the same file had already been
 * applied. These tests pin the verdict function that both the preview and the import
 * read, so the screen cannot promise an import the server refuses.
 */
const now = new Date('2026-10-29T12:00:00.000Z');

function gate(overrides: Partial<Parameters<typeof evaluateConfigPackageImportGate>[0]> = {}) {
  return evaluateConfigPackageImportGate({
    signature: 'valid',
    sourceEnvironment: 'staging',
    exportedAt: '2026-10-20T00:00:00.000Z',
    allowedSourceEnvironments: [],
    maxAgeDays: 0,
    signingKeysConfigured: true,
    confirmUnsigned: false,
    alreadyImported: false,
    hasUnresolvedReferences: false,
    now,
    ...overrides,
  });
}

describe('config package source allowlist (W3.65)', () => {
  it('accepts any source when the allowlist is empty', () => {
    expect(gate().blockers).toEqual([]);
    expect(gate({ sourceEnvironment: '' }).blockers).toEqual([]);
  });

  it('compares case-insensitively and trims', () => {
    const allowedSourceEnvironments = readAllowedSourceEnvironments(' staging, Production ');
    expect(allowedSourceEnvironments).toEqual(['staging', 'production']);
    expect(gate({ allowedSourceEnvironments }).blockers).toEqual([]);
    expect(gate({ allowedSourceEnvironments, sourceEnvironment: 'PRODUCTION' }).blockers).toEqual([]);
  });

  it('refuses a source that is not on the list, and a package that names none', () => {
    const allowedSourceEnvironments = ['staging'];
    expect(gate({ allowedSourceEnvironments, sourceEnvironment: 'laptop' }).blockers).toEqual([
      'source_not_allowed',
    ]);
    // An unnamed source cannot satisfy an allowlist: "" is not "any of them".
    expect(gate({ allowedSourceEnvironments, sourceEnvironment: '' }).blockers).toEqual([
      'source_not_allowed',
    ]);
  });
});

describe('config package freshness (W3.65)', () => {
  it('has no limit at 0 days and reports no expiry instant', () => {
    expect(configPackageExpiresAt('2020-01-01T00:00:00.000Z', 0)).toBeNull();
    expect(gate({ exportedAt: '2020-01-01T00:00:00.000Z' }).blockers).toEqual([]);
  });

  it('expires a package older than the configured window', () => {
    const exportedAt = '2026-09-01T00:00:00.000Z';
    expect(configPackageExpiresAt(exportedAt, 30)).toBe('2026-10-01T00:00:00.000Z');
    expect(gate({ exportedAt, maxAgeDays: 30 }).blockers).toEqual(['expired']);
    expect(gate({ exportedAt: '2026-10-20T00:00:00.000Z', maxAgeDays: 30 }).blockers).toEqual([]);
  });

  it('treats a nonsensical age setting as "no limit", never as "expired now"', () => {
    expect(readMaxAgeDays(undefined)).toBe(0);
    expect(readMaxAgeDays(-5)).toBe(0);
    expect(readMaxAgeDays(1.5)).toBe(0);
    expect(readMaxAgeDays('30')).toBe(0);
    expect(readMaxAgeDays(30)).toBe(30);
  });
});

describe('config package signature policy (W3.65)', () => {
  it('refuses an unsigned package when a key ring exists', () => {
    const result = gate({ signature: 'unsigned' });
    expect(result.blockers).toEqual(['signature_required']);
    // Ticking the box cannot help, so no identity proof is asked for either.
    expect(result.requiresStepUp).toBe(false);
  });

  it('allows an unsigned package only on an installation without keys, and only with the box ticked', () => {
    const unticked = gate({ signature: 'unsigned', signingKeysConfigured: false });
    expect(unticked.blockers).toEqual(['unsigned_not_confirmed']);
    expect(unticked.requiresStepUp).toBe(true);

    const ticked = gate({ signature: 'unsigned', signingKeysConfigured: false, confirmUnsigned: true });
    expect(ticked.blockers).toEqual([]);
    // Even ticked, the import needs a fresh identity proof of the person accepting it.
    expect(ticked.requiresStepUp).toBe(true);
  });

  it('never asks for a proof when the signature verified', () => {
    expect(gate({ signature: 'valid' }).requiresStepUp).toBe(false);
    const legacy = gate({ signature: 'no_key', signingKeysConfigured: false, confirmUnsigned: true });
    expect(legacy.requiresStepUp).toBe(true);
  });

  it('treats an unknown key as its own refusal', () => {
    expect(gate({ signature: 'unknown_key' }).blockers).toEqual(['signature_key_unknown']);
    expect(
      gate({ signature: 'unknown_key', signingKeysConfigured: false }).blockers,
    ).toEqual(['signature_key_unknown']);
  });

  it('reports every refusal: an expired, replayed, untickable package says all of it', () => {
    const result = gate({
      signature: 'unsigned',
      sourceEnvironment: 'laptop',
      allowedSourceEnvironments: ['staging'],
      exportedAt: '2026-01-01T00:00:00.000Z',
      maxAgeDays: 7,
      alreadyImported: true,
      hasUnresolvedReferences: true,
    });
    expect(result.blockers).toEqual([
      'signature_required',
      'source_not_allowed',
      'expired',
      'replayed',
      'unresolved_references',
    ]);
  });
});

describe('config package blocker codes (W3.65)', () => {
  it('maps every blocker to a code the API can answer with', () => {
    for (const blocker of configPackageImportBlockers) {
      expect(configPackageImportBlockerCodes[blocker]).toMatch(/^CONFIG_PACKAGE_/u);
    }
    expect(configPackageImportBlockerCodes.source_not_allowed).toBe(
      configVersioningErrorCodes.packageSourceNotAllowed,
    );
    expect(configPackageImportBlockerCodes.replayed).toBe(configVersioningErrorCodes.packageReplayed);
    expect(configPackageImportBlockerCodes.expired).toBe(configVersioningErrorCodes.packageExpired);
  });
});
