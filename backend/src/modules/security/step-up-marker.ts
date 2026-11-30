/**
 * W2.49 (`BA-security-05`) — the marker is bound to the state it proved.
 *
 * **Zašto.** Vrijednost markera bila je samo `sha256("passkey-step-up:<credentialRowId>")`, a
 * `consumeFreshConfirmation` je provjeravao isključivo **postojanje** ključa. Marker izdat prije
 * uklanjanja passkeya, promjene role ili opoziva sesije ostajao je važeći do isteka TTL-a (2 min),
 * pa je potvrda identiteta nadživjela odluku na kojoj je nastala.
 *
 * **Sada.** Marker je strukturisan zapis: subjekt, credential red koji je potvrdio, `authzVersion`
 * subjekta u trenutku potvrde i `issuedAt`. Potrošnja poredi zapis sa **aktuelnim** stanjem
 * (subjekt aktivan, credential red još postoji i pripada njemu, `authzVersion` nepromijenjen), pa
 * uklanjanje credentiala, promjena role i opoziv sesije fail-closed padaju. Format je verzionisan:
 * zapis bez verzije (stari hash) je nevažeći, ne “vjerovatno dobar”.
 */
export const stepUpMarkerVersion = 1;

export type StepUpMarker = {
  readonly v: typeof stepUpMarkerVersion;
  readonly subjectId: string;
  readonly credentialRowId: string;
  /** `User.authzVersion` at the moment the assertion was verified. */
  readonly authzVersion: number;
  /** ISO timestamp; the Redis TTL is the hard bound, this is the record. */
  readonly issuedAt: string;
};

export type StepUpMarkerState = {
  readonly subjectId: string;
  readonly credentialRowId: string | null;
  readonly credentialSubjectId: string | null;
  readonly authzVersion: number;
  readonly isActive: boolean;
};

export function encodeStepUpMarker(marker: StepUpMarker): string {
  return JSON.stringify(marker);
}

/** Strict decode: anything that is not exactly this shape is *not* a marker. */
export function parseStepUpMarker(raw: string | null | undefined): StepUpMarker | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.v !== stepUpMarkerVersion) return null;
  const subjectId = candidate.subjectId;
  const credentialRowId = candidate.credentialRowId;
  const authzVersion = candidate.authzVersion;
  const issuedAt = candidate.issuedAt;
  if (typeof subjectId !== 'string' || subjectId.length === 0) return null;
  if (typeof credentialRowId !== 'string' || credentialRowId.length === 0) return null;
  if (typeof authzVersion !== 'number' || !Number.isInteger(authzVersion) || authzVersion < 0) return null;
  if (typeof issuedAt !== 'string' || Number.isNaN(Date.parse(issuedAt))) return null;
  return { v: stepUpMarkerVersion, subjectId, credentialRowId, authzVersion, issuedAt };
}

/**
 * The whole point of the package: the proof must still describe the world it was issued in.
 * `state.credentialRowId === null` means the credential row is gone.
 */
export function stepUpMarkerStillValid(marker: StepUpMarker, state: StepUpMarkerState): boolean {
  if (!state.isActive) return false;
  if (state.subjectId !== marker.subjectId) return false;
  if (state.credentialRowId === null) return false;
  if (state.credentialSubjectId !== marker.subjectId) return false;
  if (state.authzVersion !== marker.authzVersion) return false;
  return true;
}
