/**
 * W3.50 (`BA-privacy-07`): what a verified Entra ID token says about the second
 * factor. Microsoft answers this in two claims:
 *
 * - `amr` — the authentication methods performed for this token
 *   (`["pwd", "mfa"]` after a second factor; a bare string in older libraries);
 * - `acr` — the assurance class the token was issued under.
 *
 * Only a token that *says* it went through MFA counts. A missing claim, an
 * unreadable claim or a claim naming something else is `none`: Conditional
 * Access being configured in the tenant is not evidence that this sign-in used
 * it, and the privacy identity fallback must not pretend otherwise.
 *
 * This is a pure function over the already verifiably-signed payload — it reads
 * claims, it never decides whether the token itself is genuine.
 */
export type FederatedMfaAssurance = 'mfa' | 'none';

/** `amr`/`acr` values that name a second factor in Microsoft's vocabulary. */
const mfaAssuranceTokens = new Set(['mfa', 'multipleauthn']);
const mfaAssuranceAcrSuffix = ':mfa';

export function readFederatedMfaAssurance(
  payload: Readonly<Record<string, unknown>>,
): FederatedMfaAssurance {
  return readMethodClaim(payload.amr) || readAcrClaim(payload.acr)
    ? 'mfa'
    : 'none';
}

/** `amr`: an array of method names, or a single string in older payloads. */
function readMethodClaim(value: unknown): boolean {
  if (typeof value === 'string') {
    return isMfaMethod(value);
  }
  if (!Array.isArray(value)) {
    return false;
  }
  return value.some((item) => typeof item === 'string' && isMfaMethod(item));
}

function isMfaMethod(value: string): boolean {
  return mfaAssuranceTokens.has(value.trim().toLowerCase());
}

/**
 * `acr`: Microsoft's assurance class. `mfa` may appear as its own token or as
 * the last segment of a class URN (`urn:...:mfa`); anything else is not a
 * second factor.
 */
function readAcrClaim(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return (
    normalized === 'mfa' ||
    normalized.endsWith(mfaAssuranceAcrSuffix) ||
    normalized.split(/[.:/]/).includes('mfa')
  );
}
