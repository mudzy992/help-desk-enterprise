import { createHash } from 'node:crypto';
import { computeTombstones, readTombstoneKey } from '../privacy/anonymization/tombstones';

/**
 * W2.47 (`BA-users-09`) — the deletion entry never carries a direct identifier.
 *
 * **Zašto.** `user.deleted` je do W2.47 nosio `before.displayName` i `before.email`. Generički
 * sanitizer audita (`audit-event-policy.ts`) ih je pretvarao u `[PSEUDONYMIZED]`, pa PII nije
 * završio u lancu — ali je zapis izgubio svaku forenzičku vrijednost: dva obrisana korisnika su
 * izgledala identično, a privacy tim nije imao način da zapis dovede u vezu sa zahtjevom za
 * brisanje. Uz to je brisanje predavalo identifikatore sanitizeru kao **jedinu** odbranu: svaka
 * promjena allowliste ili regexa bi tiho upisala e-mail u append-only lanac koji se ne može
 * prepisati. Zato brisanje sada samo **računa** pseudonim i nikad ne predaje identifikator.
 *
 * **Fingerprint.** `HMAC-SHA256(PRIVACY_TOMBSTONE_KEY, "email:<normalized>")` — isti izraz koji
 * privacy modul već upisuje kao tombstone (`anonymization/tombstones.ts`), pa se zapis o brisanju
 * može pronaći iz zahtjeva za brisanje bez ijednog plaintext identifikatora. Ključ se ne mijenja
 * po zapisu; rotacija je pokrivena postojećim `PRIVACY_TOMBSTONE_KEY_PREVIOUS` ugovorom
 * (`readTombstoneMatchKeys`). Kad ključa nema (samo test/dev bez `MFA_ENCRYPTION_KEY`), polje je
 * `null` — nikad se ne pada nazad na plaintext.
 */
export type UserDeletedAuditMetadata = {
  readonly before: {
    readonly isActive: boolean;
    readonly isLocalOnly: boolean;
    readonly organizationalUnitId: string | null;
  };
  readonly subject: {
    readonly fingerprint: string | null;
    readonly scheme: string;
  };
  readonly retention: {
    readonly category: 'audit';
    readonly directIdentifiers: 'excluded';
    readonly legalBasis: string;
    readonly redaction: 'privacy_erasure';
  };
};

/** Marker whose meaning the audit reader and the privacy docs both quote. */
export const userDeletedRetentionContract = {
  category: 'audit',
  directIdentifiers: 'excluded',
  /** ZZLP BiH (Sl. glasnik BiH 12/25) čl. 6(1)(c): administracija računa. */
  legalBasis: 'zzlp-6-1-c-account-administration',
  /** The row is found and sealed by the erasure workflow through the fingerprint. */
  redaction: 'privacy_erasure',
} as const;

export const userDeletedFingerprintScheme = 'hmac-sha256:privacy-tombstone:v2';

/**
 * The pseudonym of one person's e-mail, in the same form the erasure writes it.
 * `null` when the installation has no tombstone key (never a plaintext fallback).
 */
export function deletedSubjectFingerprint(
  email: string,
  key: Buffer | null = readTombstoneKey(),
): string | null {
  if (key === null) return null;
  return computeTombstones(key, { email })[0] ?? null;
}

/**
 * A caller without the privacy key can still write a stable fingerprint: the user id is a random
 * cuid, so an unkeyed digest reveals nothing that `entityId` does not already carry. The scheme
 * field says which form was used, so a reader never has to guess.
 */
export function unkeyedSubjectFingerprint(userId: string): string {
  return createHash('sha256').update(`user-deleted:${userId}`).digest('hex');
}

/** Kept next to the helpers because the label is part of the contract, not the key. */
export const unkeyedFingerprintScheme = 'sha256:user-id';

export function userDeletedAuditMetadata(input: {
  readonly userId: string;
  readonly email: string;
  readonly isActive: boolean;
  readonly isLocalOnly: boolean;
  readonly organizationalUnitId: string | null;
  readonly key?: Buffer | null;
}): UserDeletedAuditMetadata {
  const fingerprint = deletedSubjectFingerprint(input.email, input.key ?? readTombstoneKey());
  return {
    before: {
      isActive: input.isActive,
      isLocalOnly: input.isLocalOnly,
      organizationalUnitId: input.organizationalUnitId,
    },
    subject:
      fingerprint === null
        ? { fingerprint: unkeyedSubjectFingerprint(input.userId), scheme: unkeyedFingerprintScheme }
        : { fingerprint, scheme: userDeletedFingerprintScheme },
    retention: { ...userDeletedRetentionContract },
  };
}
