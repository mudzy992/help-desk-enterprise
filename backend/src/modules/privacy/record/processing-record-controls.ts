/*
  W3.87 (`BA-privacy-12`): a processing record may not claim what it never checked.

  The measures section said "transport over HTTPS/TLS", "antivirus scan",
  "database backup and disaster recovery plan", "anonymizations re-applied after
  restore" — all of it static text, identical on an installation with no TLS, no
  scanner and no restore test. That is the wrong direction for a document a
  controller signs: a declared control and a verified control are different facts,
  and merging them into one sentence makes the weaker of the two look like the
  stronger.

  So the record separates them. Each measure row carries its **declared** text
  (what the installation intends) and a **status** with the evidence that produced
  it and when it was last verified:

  * `verified`   - an actual check ran and passed now (live probe, this request);
  * `configured` - read from live configuration or enforced by code, not probed;
  * `failed`     - a check ran and did not pass; the record says so instead of hiding it;
  * `unverified` - nothing in the application can prove it; a human has to attach it.

  The pure rules live here so they are testable without a database, a scanner or a
  TLS terminator.
*/

export type RecordLocale = 'bs' | 'en';

export type ControlStatus = 'verified' | 'configured' | 'failed' | 'unverified';

export const controlIds = [
  'access',
  'authentication',
  'mfa',
  'encryption',
  'audit',
  'attachments',
  'continuity',
] as const;

export type ControlId = (typeof controlIds)[number];

export type ControlOutcome = {
  readonly id: ControlId;
  readonly status: ControlStatus;
  /** One sentence: what was checked and what it returned. Never a secret, never a host name. */
  readonly evidence: string;
  /** When the check ran, ISO. `null` for `unverified` - there is nothing to date. */
  readonly lastVerifiedAt: string | null;
};

/**
 * What the application can actually observe at the moment the record is built.
 *
 * Everything is optional on purpose: an installation without a scanner or without
 * an edge proxy must produce an honest record, not a failed request.
 */
export type ControlEvidenceInput = {
  readonly now: Date;
  /** `https` only when the request itself says so (proxy header or socket). */
  readonly requestScheme: string | null;
  readonly clamav: { readonly configured: boolean; readonly reachable: boolean | null };
  /** The erasure ledger: `null` when it could not be read at all. */
  readonly erasureLedger: { readonly readable: boolean | null; readonly entries: number | null };
  readonly entraEnabled: boolean;
  readonly passwordMinLength: number | null;
  readonly mfaRequiredForAdmins: boolean;
};

const summaries = {
  bs: {
    verified: (n: number) => `provjereno u aplikaciji: ${n}`,
    configured: (n: number) => `iz konfiguracije/koda: ${n}`,
    unverified: (n: number) => `bez dokaza u aplikaciji: ${n}`,
    failed: (n: number) => `provjera nije prošla: ${n}`,
    tlsOn: 'zahtjev je stigao preko HTTPS-a (X-Forwarded-Proto/socket)',
    tlsOff: 'zahtjev je stigao preko običnog HTTP-a — prenos nije šifrovan',
    tlsUnknown: 'aplikacija ne vidi šemu zahtjeva (nema proxy headera ni TLS socket-a)',
    encryptionCode: 'TOTP tajne i paketi izvoza su AES-256-GCM u kodu (W8/W9)',
    clamavOk: 'ClamAV je odgovorio na probe iz ovog procesa',
    clamavDown: 'ClamAV je konfigurisan, ali nije odgovorio na probu',
    clamavOff: 'skeniranje priloga nije konfigurisano (CLAMAV_HOST prazan)',
    ledgerOk: (n: number) => `ledger anonimizacija je čitljiv i provjeren (${n} zapisa) — ponovna primjena nakon povrata ima izvor`,
    ledgerBroken: 'ledger anonimizacija nije čitljiv — ponovna primjena nakon povrata nije dokaziva',
    backupNone: 'aplikacija ne prima signal o backupu; dokaz je izvještaj backup/restore testa izvan aplikacije',
    accessCode: 'RBAC guardovi i vidljivost po organizacionim jedinicama su u kodu',
    auditCode: 'dnevnik revizije s hash lancem je u kodu; kontrolne tačke pri brisanju',
    authConfig: (entra: boolean, min: number | null) =>
      `${entra ? 'Entra ID (SSO) i lokalne lozinke' : 'lokalne lozinke'}${min ? `, min. ${min} znakova` : ''}; ograničenje pokušaja prijave`,
    mfaConfig: (required: boolean) => (required ? 'TOTP je obavezan za administratore' : 'TOTP je dostupan, ali nije obavezan'),
    warning: (id: ControlId) => `Kontrola „${id}" nije provjerena u aplikaciji — priložite dokaz (backup/restore test, TLS na ivici, skener).`,
    headline: 'Deklarisano nije isto što i provjereno',
  },
  en: {
    verified: (n: number) => `verified in the application: ${n}`,
    configured: (n: number) => `from configuration/code: ${n}`,
    unverified: (n: number) => `without in-application evidence: ${n}`,
    failed: (n: number) => `checks that did not pass: ${n}`,
    tlsOn: 'this request arrived over HTTPS (X-Forwarded-Proto/socket)',
    tlsOff: 'this request arrived over plain HTTP — transport is not encrypted',
    tlsUnknown: 'the application cannot see the request scheme (no proxy header, no TLS socket)',
    encryptionCode: 'TOTP secrets and export packages are AES-256-GCM in code (W8/W9)',
    clamavOk: 'ClamAV answered a probe from this process',
    clamavDown: 'ClamAV is configured but did not answer the probe',
    clamavOff: 'attachment scanning is not configured (CLAMAV_HOST empty)',
    ledgerOk: (n: number) => `the erasure ledger is readable and verified (${n} entries) — re-application after a restore has a source`,
    ledgerBroken: 'the erasure ledger cannot be read — re-application after a restore is not provable',
    backupNone: 'the application receives no backup signal; the evidence is a backup/restore test report from outside it',
    accessCode: 'RBAC guards and organisational-unit visibility are in code',
    auditCode: 'hash-chained audit log is in code, with checkpoints on deletion',
    authConfig: (entra: boolean, min: number | null) =>
      `${entra ? 'Entra ID (SSO) and local passwords' : 'local passwords'}${min ? `, min ${min} characters` : ''}; login attempts are limited`,
    mfaConfig: (required: boolean) => (required ? 'TOTP is required for administrators' : 'TOTP is available but not required'),
    warning: (id: ControlId) => `Control "${id}" is not verified in the application — attach the evidence (backup/restore test, TLS at the edge, scanner).`,
    headline: 'Declared is not the same as verified',
  },
} as const;

export type ControlEvidenceSummary = {
  readonly controls: readonly ControlOutcome[];
  readonly counts: {
    readonly verified: number;
    readonly configured: number;
    readonly unverified: number;
    readonly failed: number;
  };
  /** Localized, one line per control that has no in-application proof or failed one. */
  readonly warnings: readonly string[];
  readonly headline: string;
  readonly countsLine: string;
};

/**
 * The evidence rows for one generated record.
 *
 * The TLS verdict is about **this request**: it is the only transport fact the
 * application can see, and a claim about "transport over HTTPS" that is not tied to
 * an observation is exactly the defect. `failed` is used when the observation
 * exists and contradicts the claim - an HTTP request on a record that declares TLS.
 */
export function buildControlEvidence(
  input: ControlEvidenceInput,
  locale: RecordLocale,
): ControlEvidenceSummary {
  const t = summaries[locale];
  const at = input.now.toISOString();
  const scheme = (input.requestScheme ?? '').trim().toLowerCase();

  const tlsStatus: ControlStatus =
    scheme === 'https' ? 'verified' : scheme === 'http' ? 'failed' : 'unverified';
  const tlsEvidence =
    scheme === 'https' ? t.tlsOn : scheme === 'http' ? t.tlsOff : t.tlsUnknown;

  const clamavStatus: ControlStatus =
    !input.clamav.configured ? 'unverified' : input.clamav.reachable === true ? 'verified' : 'failed';
  const clamavEvidence = !input.clamav.configured
    ? t.clamavOff
    : input.clamav.reachable === true
      ? t.clamavOk
      : t.clamavDown;

  const ledgerStatus: ControlStatus =
    input.erasureLedger.readable === true ? 'verified' : input.erasureLedger.readable === false ? 'failed' : 'unverified';
  const ledgerEvidence =
    input.erasureLedger.readable === true
      ? t.ledgerOk(input.erasureLedger.entries ?? 0)
      : t.ledgerBroken;

  const controls: ControlOutcome[] = [
    { id: 'access', status: 'configured', evidence: t.accessCode, lastVerifiedAt: at },
    {
      id: 'authentication',
      status: 'configured',
      evidence: t.authConfig(input.entraEnabled, input.passwordMinLength),
      lastVerifiedAt: at,
    },
    {
      id: 'mfa',
      status: input.mfaRequiredForAdmins ? 'configured' : 'unverified',
      evidence: t.mfaConfig(input.mfaRequiredForAdmins),
      lastVerifiedAt: input.mfaRequiredForAdmins ? at : null,
    },
    { id: 'encryption', status: tlsStatus, evidence: `${t.encryptionCode}; ${tlsEvidence}`, lastVerifiedAt: tlsStatus === 'unverified' ? null : at },
    { id: 'audit', status: 'configured', evidence: t.auditCode, lastVerifiedAt: at },
    { id: 'attachments', status: clamavStatus, evidence: clamavEvidence, lastVerifiedAt: clamavStatus === 'unverified' ? null : at },
    {
      id: 'continuity',
      status: ledgerStatus === 'verified' ? 'verified' : ledgerStatus,
      evidence: `${t.backupNone}; ${ledgerEvidence}`,
      lastVerifiedAt: ledgerStatus === 'unverified' ? null : at,
    },
  ];

  const count = (status: ControlStatus) => controls.filter((control) => control.status === status).length;
  const counts = {
    verified: count('verified'),
    configured: count('configured'),
    unverified: count('unverified'),
    failed: count('failed'),
  };
  const warnings = controls
    .filter((control) => control.status === 'unverified' || control.status === 'failed')
    .map((control) => t.warning(control.id));

  return {
    controls,
    counts,
    warnings,
    headline: t.headline,
    countsLine: [t.verified(counts.verified), t.configured(counts.configured), t.unverified(counts.unverified), t.failed(counts.failed)].join(' · '),
  };
}
