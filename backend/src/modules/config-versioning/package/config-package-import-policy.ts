import type { ConfigVersioningErrorCode } from '../config-versioning.constants';
import { configVersioningErrorCodes } from '../config-versioning.constants';
import type { ConfigPackageSignatureState } from './config-package.types';

/**
 * W3.65 (`BA-config-versioning-13`): the import was a parser and a permission.
 *
 * Nothing asked where a package came from, how old it was, whether the signature was
 * produced by a key this installation trusts, or whether the very same file had already
 * been applied here. This module is the single place that answers those four questions,
 * so **preview and import cannot disagree**: the preview renders the same verdict the
 * import refuses on, and the refusal names the same blocker.
 */

/** Why a package may not be imported. Closed set — the screen translates each one. */
export const configPackageImportBlockers = [
  'signature_invalid',
  'signature_key_unknown',
  'signature_required',
  'unsigned_not_confirmed',
  'source_not_allowed',
  'expired',
  'replayed',
  'unresolved_references',
] as const;

export type ConfigPackageImportBlocker = (typeof configPackageImportBlockers)[number];

export type ConfigPackageImportGate = {
  readonly blockers: readonly ConfigPackageImportBlocker[];
  /** The operator asserted the origin; the import additionally needs a fresh identity proof. */
  readonly requiresStepUp: boolean;
};

export type ConfigPackageImportGateInput = {
  readonly signature: ConfigPackageSignatureState;
  readonly sourceEnvironment: string;
  readonly exportedAt: string;
  readonly allowedSourceEnvironments: readonly string[];
  readonly maxAgeDays: number;
  /** True when the installation has at least one trusted signing key. */
  readonly signingKeysConfigured: boolean;
  readonly confirmUnsigned: boolean;
  readonly alreadyImported: boolean;
  readonly hasUnresolvedReferences: boolean;
  readonly now: Date;
};

/** `staging, Production ` → `['staging','production']`; empty means "any source". */
export function readAllowedSourceEnvironments(value: unknown): readonly string[] {
  if (typeof value !== 'string') return [];
  return Object.freeze(
    value
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry !== ''),
  );
}

/** Anything that is not a non-negative whole number is "no limit" — never "expired now". */
export function readMaxAgeDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return 0;
  return value;
}

/** ISO instant after which `exportedAt` is too old, or null when there is no limit. */
export function configPackageExpiresAt(exportedAt: string, maxAgeDays: number): string | null {
  if (maxAgeDays <= 0) return null;
  const exported = Date.parse(exportedAt);
  if (Number.isNaN(exported)) return null;
  return new Date(exported + maxAgeDays * 86_400_000).toISOString();
}

export function evaluateConfigPackageImportGate(
  input: ConfigPackageImportGateInput,
): ConfigPackageImportGate {
  const blockers: ConfigPackageImportBlocker[] = [];
  const signatureVerifiable = input.signature === 'valid';

  if (input.signature === 'invalid') blockers.push('signature_invalid');
  if (input.signature === 'unknown_key') blockers.push('signature_key_unknown');
  // "The operator has not ticked the box yet" is the last thing to say: a package that
  // is also expired, from a refused source, or already imported has an answer the screen
  // cannot act on by ticking anything.
  // "Unsigned" and "signed by a key nobody here knows" are different questions; only the
  // first one can be answered by ticking a box.
  const unsigned = input.signature === 'unsigned' || input.signature === 'no_key';
  const unsignedNotConfirmed = unsigned && !input.signingKeysConfigured && !input.confirmUnsigned;
  if (!signatureVerifiable && input.signingKeysConfigured && input.signature !== 'invalid') {
    // W3.65: with keys configured, "no usable signature" is a refusal, not a checkbox.
    // Without keys the installation can never verify anything, so the operator may
    // still accept the file — explicitly, with a fresh proof of who they are.
    if (input.signature !== 'unknown_key') blockers.push('signature_required');
  }

  if (input.allowedSourceEnvironments.length > 0) {
    const source = input.sourceEnvironment.trim().toLowerCase();
    // An unnamed source cannot satisfy an allowlist: "" is not "any of them".
    if (source === '' || !input.allowedSourceEnvironments.includes(source)) {
      blockers.push('source_not_allowed');
    }
  }

  const expiresAt = configPackageExpiresAt(input.exportedAt, input.maxAgeDays);
  if (expiresAt !== null && input.now.getTime() > Date.parse(expiresAt)) {
    blockers.push('expired');
  }

  if (input.alreadyImported) blockers.push('replayed');
  if (input.hasUnresolvedReferences) blockers.push('unresolved_references');
  if (unsignedNotConfirmed) blockers.push('unsigned_not_confirmed');

  return {
    blockers,
    requiresStepUp: !signatureVerifiable && !input.signingKeysConfigured,
  };
}

/**
 * Blocker → the code the API answers with. Order matters: the first blocker is the one
 * the caller is told about, because a screen can act on one reason but not on five.
 */
export const configPackageImportBlockerCodes: Readonly<
  Record<ConfigPackageImportBlocker, ConfigVersioningErrorCode>
> = Object.freeze({
  signature_invalid: configVersioningErrorCodes.packageSignatureInvalid,
  signature_key_unknown: configVersioningErrorCodes.packageSignatureKeyUnknown,
  signature_required: configVersioningErrorCodes.packageSignatureRequired,
  unsigned_not_confirmed: configVersioningErrorCodes.packageUnsignedNotConfirmed,
  source_not_allowed: configVersioningErrorCodes.packageSourceNotAllowed,
  expired: configVersioningErrorCodes.packageExpired,
  replayed: configVersioningErrorCodes.packageReplayed,
  unresolved_references: configVersioningErrorCodes.packageBlocked,
});
