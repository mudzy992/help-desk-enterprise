/**
 * W3.93 (`BA-config-versioning-20`): the module's test evidence as a **table that is
 * checked**, not as a sentence in an audit.
 *
 * The finding said "tri od četiri suitea compile-blockirana; nema
 * concurrency/fault/parity test matrice". The compile blockers are long gone
 * (`W3.32`–`W3.33`), but the second half stayed true and got worse as the module
 * grew: by now there are **58 spec files**, and nothing in the repository said which
 * file proves which claim. Two things follow from that, and both happened:
 *
 * - a documentation table nobody checks rots silently - a renamed `it(...)` or a
 *   deleted spec turns no test red, because no test knows the evidence was promised;
 * - thirty-six error codes lived in `configVersioningErrorCodes`, and **nineteen of
 *   them appeared in no spec at all**. `CONFIG_APPLY_FAILED` could have been renamed
 *   tomorrow and CI would stay green while the screen lost its message.
 *
 * So the matrix is code: every row names the specs it rests on and at least one
 * anchor test by its exact title, every audit phrase must be mapped to a row, and
 * every error code must be named by a spec. `config-versioning-test-matrix.spec.ts`
 * reads the files from disk and fails when any of that stops being true.
 */

/** One claim the module makes, and the specs that back it. */
export type ConfigVersioningTestMatrixRow = {
  readonly id: string;
  readonly family: 'concurrency' | 'fault' | 'parity' | 'lifecycle' | 'audit' | 'api' | 'refusal' | 'matrix';
  /** One sentence an operator could read: what this row promises. */
  readonly claim: string;
  /** Audit phrases (see `configVersioningAuditFlows`) this row answers. */
  readonly auditFlows: readonly string[];
  /** Every spec file whose tests support the claim. */
  readonly specs: readonly string[];
  /** At least one anchor: a spec plus the exact title of a test inside it. */
  readonly evidence: readonly { readonly spec: string; readonly test: string }[];
};

/**
 * The gaps audit 30 §11 names, plus the finding's own three words.
 *
 * §11 lists what E2E 09 does *not* cover; each phrase is a flow this module must be
 * able to prove with a unit or integration test, whatever the E2E suite does.
 */
export const configVersioningAuditFlows = [
  { id: 'parallel-activations', phrase: 'dvije paralelne aktivacije' },
  { id: 'version-race', phrase: 'version race' },
  { id: 'unsigned-replayed-package', phrase: 'unsigned/replayed package' },
  { id: 'apply-failure', phrase: 'apply failure' },
  { id: 'orphan-rollback', phrase: 'orphan rollback' },
  { id: 'missing-catalog-template-row', phrase: 'missing catalog/template row' },
  { id: 'post-apply-parity', phrase: 'post-apply parity' },
  { id: 'partial-scope', phrase: 'partial scope' },
  { id: 'validation-disabled', phrase: 'validation disabled' },
  { id: 'scoped-global-auth', phrase: 'scoped/global auth' },
  { id: 'cache-consistency', phrase: 'cache consistency' },
  { id: 'concurrency', phrase: 'concurrency — dva pisca u istom trenutku' },
  { id: 'fault', phrase: 'fault — pad, korupcija i granica budžeta' },
  { id: 'parity', phrase: 'parity — ono što je primijenjeno je ono što snimak kaže' },
  { id: 'audit-trail', phrase: 'audit trag za promjenu i za čitanje sadržaja' },
  { id: 'refusal-naming', phrase: 'svaki kod odbijanja je imenovan testom' },
  { id: 'proof-matrix', phrase: 'ova tabela se provjerava' },
  { id: 'api', phrase: 'API površina: paginacija, kursor, odgovor' },
  { id: 'retention-expiry', phrase: 'istekao snimak se odbija po imenu na svakoj odluci' },
] as const;

export const configVersioningTestMatrix: readonly ConfigVersioningTestMatrixRow[] = [
  {
    id: 'concurrency-activation',
    family: 'concurrency',
    claim:
      'Dvije paralelne aktivacije daju tačno jedan ACTIVE red; gubitnik čita ono što je pobjednik commit-ovao.',
    auditFlows: ['parallel-activations', 'concurrency'],
    specs: [
      'config-version-activation.integration.spec.ts',
      'lock-config-activation.spec.ts',
    ],
    evidence: [
      { spec: 'config-version-activation.integration.spec.ts', test: 'lets exactly one of two locked writers promote the candidate' },
      { spec: 'lock-config-activation.spec.ts', test: 'takes one transaction-scoped advisory lock, by name' },
    ],
  },
  {
    id: 'concurrency-numbering',
    family: 'concurrency',
    claim:
      'Dva paralelna kreatora dobijaju dva različita broja; izgubljena trka je retry, ne 500.',
    auditFlows: ['version-race', 'concurrency'],
    specs: [
      'config-version-number.integration.spec.ts',
      'create-config-version-row.spec.ts',
    ],
    evidence: [
      { spec: 'config-version-number.integration.spec.ts', test: 'gives two simultaneous creators two different numbers' },
      { spec: 'create-config-version-row.spec.ts', test: 'retries a lost race instead of surfacing P2002 as a 500' },
    ],
  },
  {
    id: 'concurrency-status',
    family: 'concurrency',
    claim:
      'Status prelaz je compare-and-set: drugi validator je idempotentan, a pokretanje na pomjeren red je CONFIG_STALE.',
    auditFlows: ['parallel-activations', 'concurrency'],
    specs: [
      'config-version-status-cas.spec.ts',
      'map-active-version-conflict.spec.ts',
    ],
    evidence: [
      { spec: 'config-version-status-cas.spec.ts', test: 'is idempotent when the other writer did the same thing' },
      { spec: 'config-version-status-cas.spec.ts', test: 'answers CONFIG_STALE when the row moved somewhere else' },
    ],
  },
  {
    id: 'concurrency-settings-apply',
    family: 'concurrency',
    claim:
      'Primjena postavki iz snimka i oba check-then-create bootstrap pisca (direktorij i interni email domen super-admina) uzimaju isti ConfigRevision lock unutar transakcije; ako P2002 ipak otkrije koliziju ključa, bilježe se ključ i stanje locka, a cijela rollbackovana transakcija ponavlja se jednom.',
    auditFlows: ['concurrency'],
    specs: [
      'apply-settings-snapshot.spec.ts',
      'apply-settings-snapshot.integration.spec.ts',
      'retry-config-settings-upsert-conflict.spec.ts',
    ],
    evidence: [
      { spec: 'apply-settings-snapshot.spec.ts', test: 'takes the settings revision lock before the first snapshot upsert' },
      { spec: 'retry-config-settings-upsert-conflict.spec.ts', test: 'retries the full operation once after the first transaction rejects' },
      { spec: 'apply-settings-snapshot.integration.spec.ts', test: 'queues snapshot upserts behind the seed check-and-create transaction' },
      { spec: 'apply-settings-snapshot.integration.spec.ts', test: 'queues activation behind the transactional install email-domain seed writer' },
    ],
  },
  {
    id: 'concurrency-import',
    family: 'concurrency',
    claim:
      'Od dva paralelna importa istog paketa prolazi tačno jedan; ledger se preuzima prije numeracije.',
    auditFlows: ['unsigned-replayed-package', 'concurrency'],
    specs: [
      'package/config-package-import.integration.spec.ts',
    ],
    evidence: [
      { spec: 'package/config-package-import.integration.spec.ts', test: 'lets exactly one of two concurrent imports of the same package through' },
      { spec: 'package/config-package-import.integration.spec.ts', test: 'leaves no version behind when the ledger claims the package first' },
    ],
  },
  {
    id: 'fault-apply',
    family: 'fault',
    claim:
      'Pad u domenu unutar apply transakcije ne ostavlja ACTIVE red i imenuje redove koji nisu primijenjeni.',
    auditFlows: ['apply-failure', 'fault', 'missing-catalog-template-row'],
    specs: [
      'apply-config-snapshot-scopes.spec.ts',
      'apply-catalog-snapshot.spec.ts',
      'apply-templates-snapshot.spec.ts',
      'find-unapplied-snapshot-rows.spec.ts',
      'persist-activated-config-version.spec.ts',
    ],
    evidence: [
      { spec: 'persist-activated-config-version.spec.ts', test: 'promotes nothing when the apply wrote less than the snapshot carried (W3.33)' },
      { spec: 'map-active-version-conflict.spec.ts', test: 'maps an incomplete apply to 409 naming the rows, so nothing looks activated' },
    ],
  },
  {
    id: 'fault-snapshot',
    family: 'fault',
    claim:
      'Snimak koji ne odgovara svom otisku, prelazi budžet ili se ne može parsirati odbija se prije upotrebe.',
    auditFlows: ['fault'],
    specs: [
      'config-snapshot-integrity.spec.ts',
      'parse-config-snapshot.spec.ts',
      'catalog-state-hash.spec.ts',
      'validate-catalog-domain-snapshot.spec.ts',
    ],
    evidence: [
      { spec: 'config-snapshot-integrity.spec.ts', test: 'refuses a tampered row with the hashes it compared, and never parses it' },
      { spec: 'config-snapshot-integrity.spec.ts', test: 'refuses a snapshot over the write budget before it becomes a row' },
    ],
  },
  {
    id: 'fault-shadow',
    family: 'fault',
    claim:
      'Shadow odbija nemjerljiv uzorak i presudu ispod praga; kapija to imenuje pri aktivaciji.',
    auditFlows: ['fault'],
    specs: [
      'execute-config-shadow.spec.ts',
      'assert-shadow-evidence-accepted.spec.ts',
      'shadow-acceptance-policy.spec.ts',
      'shadow-sample.spec.ts',
      'record-shadow-evidence.spec.ts',
      'shadow-evidence.integration.spec.ts',
      'compute-shadow-diff.spec.ts',
      'config-activation-validation-gate.spec.ts',
    ],
    evidence: [
      { spec: 'execute-config-shadow.spec.ts', test: 'refuses to run at all when shadow mode is switched off' },
      { spec: 'assert-shadow-evidence-accepted.spec.ts', test: 'refuses an activation whose version was never shadowed' },
      { spec: 'shadow-sample.spec.ts', test: 'round-robins across strata, newest first inside each of them' },
    ],
  },
  {
    id: 'fault-package',
    family: 'fault',
    claim:
      'Paket se odbija po imenu: potpis, nepoznat ključ, izvor, starost, replay i budžeti polja.',
    auditFlows: ['unsigned-replayed-package', 'fault'],
    specs: [
      'package/config-package.spec.ts',
      'package/config-package-import-policy.spec.ts',
      'package/config-package-import-guard.spec.ts',
      'package/config-package-integrity.spec.ts',
      'package/config-package-budgets.spec.ts',
      'package/parse-config-package-bounds.spec.ts',
      'package/config-package-export-step-up.spec.ts',
    ],
    evidence: [
      { spec: 'package/config-package-import-policy.spec.ts', test: 'refuses an unsigned package when a key ring exists' },
      { spec: 'package/config-package.spec.ts', test: 'checksums canonically and verifies HMAC signatures' },
    ],
  },
  {
    id: 'parity-apply',
    family: 'parity',
    claim:
      'Primijenjena transakcija sadrži tačno ono što snimak kaže; ugovor po domenu je eksplicitan.',
    auditFlows: ['post-apply-parity', 'parity'],
    specs: [
      'config-apply-contract.spec.ts',
      'verify-applied-config-snapshot.spec.ts',
      'apply-catalog-snapshot.integration.spec.ts',
      'apply-templates-snapshot.integration.spec.ts',
      'load-current-service-lifecycle-configuration.spec.ts',
      'assert-config-activation-has-domain.spec.ts',
      'build-config-apply-plan.spec.ts',
    ],
    evidence: [
      { spec: 'verify-applied-config-snapshot.spec.ts', test: 'passes when the transaction holds exactly what the snapshot says' },
      { spec: 'config-apply-contract.spec.ts', test: 'describes every domain, in a stable order, with a declared parity strategy' },
      { spec: 'build-config-apply-plan.spec.ts', test: 'counts the changes of every domain and keeps the apply contract next to them' },
    ],
  },
  {
    id: 'parity-rollback',
    family: 'parity',
    claim:
      'Rollback nastaje unutar aktivacijske transakcije i vraća raniji snimak, ne prazan red.',
    auditFlows: ['orphan-rollback', 'parity'],
    specs: [
      'execute-config-rollback.spec.ts',
    ],
    evidence: [
      { spec: 'execute-config-rollback.spec.ts', test: 'creates the rollback version inside the activation transaction, ready for activation' },
      { spec: 'execute-config-rollback.spec.ts', test: 'refuses a version that is not the active one' },
    ],
  },
  {
    id: 'parity-collect',
    family: 'parity',
    claim:
      'Snimak se skuplja samo iz svojih scope-ova i projicira u iste domenе koje apply čita.',
    auditFlows: ['partial-scope', 'parity'],
    specs: [
      'collect-config-snapshot.spec.ts',
      'project-config-snapshot-to-scopes.spec.ts',
      'config-versioning-scopes.spec.ts',
      'parse-snapshot-templates.spec.ts',
    ],
    evidence: [
      { spec: 'collect-config-snapshot.spec.ts', test: 'captures only the sections its scope owns (W3.29)' },
    ],
  },
  {
    id: 'lifecycle-retention',
    family: 'lifecycle',
    claim:
      'Istekao snimak ostaje parsabilan skelet, a svaka odluka ga odbija po imenu.',
    auditFlows: ['retention-expiry'],
    specs: [
      'config-snapshot-redaction.spec.ts',
      'assert-config-version-ready-for-activation.spec.ts',
      'config-versioning.validate.spec.ts',
    ],
    evidence: [
      { spec: 'config-snapshot-redaction.spec.ts', test: 'refuses an expired version by name on every decision path' },
      { spec: 'config-versioning.validate.spec.ts', test: 'flags incomplete SLA priority coverage' },
    ],
  },
  {
    id: 'audit-trail',
    family: 'audit',
    claim:
      'Svaka promjena i svako čitanje sadržaja ostavlja audit red koji politika dozvoljava.',
    auditFlows: ['audit-trail'],
    specs: [
      'config-version-audit.service.spec.ts',
      'config-version-audit-context.spec.ts',
    ],
    evidence: [
      { spec: 'config-version-audit.service.spec.ts', test: 'cannot smuggle snapshot content through the read entry' },
      { spec: 'config-version-audit.service.spec.ts', test: 'records a content read with the operation, not the content' },
    ],
  },
  {
    id: 'invalidation',
    family: 'fault',
    claim:
      'Obavijest o primjeni je dug u outbox-u; pad objave vraća apply transakciju.',
    auditFlows: ['cache-consistency', 'fault'],
    specs: [
      'configuration-invalidation.spec.ts',
      'configuration-invalidation.bridge.spec.ts',
      'configuration-invalidation.dispatcher.spec.ts',
      'configuration-invalidation.integration.spec.ts',
    ],
    evidence: [
      { spec: 'configuration-invalidation.spec.ts', test: 'propagates a failure so the apply transaction rolls back with it' },
    ],
  },
  {
    id: 'api-surface',
    family: 'api',
    claim:
      'Lista je paginirana, kursor je broj verzije, a odgovor ne nosi sadržaj koji mu ne pripada.',
    auditFlows: ['api'],
    specs: [
      'config-version-page.spec.ts',
      'config-versioning.list.spec.ts',
      'to-config-version-response.spec.ts',
      'parse-config-versioning-configuration.spec.ts',
    ],
    evidence: [
      { spec: 'config-version-page.spec.ts', test: 'reads a cursor only when it is a version number' },
    ],
  },
  {
    id: 'validation-gate',
    family: 'lifecycle',
    claim:
      'Validacija uvijek kapija aktivaciju, i kad je prekidač isključen; DRAFT sa nalazima ostaje DRAFT.',
    auditFlows: ['validation-disabled'],
    specs: [
      'config-activation-validation-gate.spec.ts',
      'config-versioning.validate.spec.ts',
      'assert-config-version-ready-for-activation.spec.ts',
    ],
    evidence: [
      { spec: 'config-activation-validation-gate.spec.ts', test: 'leaves the DRAFT in DRAFT when the snapshot has issues, whatever the switch says' },
    ],
  },
  {
    id: 'authorization-surface',
    family: 'api',
    claim:
      'Svaka mutirajuća ruta zamjenjuje read politiku svojom dozvolom; read ruta nasljeđuje samo config.version.read.',
    auditFlows: ['scoped-global-auth'],
    specs: ['config-versioning-authorization.spec.ts'],
    evidence: [
      { spec: 'config-versioning-authorization.spec.ts', test: 'requires the read permission for the whole controller' },
    ],
  },
  {
    id: 'refusal-naming',
    family: 'refusal',
    claim:
      'Svaki kod odbijanja modula imenuje test: podignut gdje ga unit može dohvatiti, mapiran gdje samo API granica može.',
    auditFlows: ['refusal-naming', 'fault'],
    specs: [
      'config-versioning-refusals.spec.ts',
    ],
    evidence: [
      { spec: 'config-versioning-refusals.spec.ts', test: 'raised: CONFIG_APPLY_FAILED when a domain write fails inside the transaction' },
      { spec: 'config-versioning-refusals.spec.ts', test: 'mapped: CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED reaches the client as a 503' },
    ],
  },
  {
    id: 'proof-matrix',
    family: 'matrix',
    claim:
      'Ova tabela se provjerava: svaki red pokazuje na test koji postoji i nijedan spec nije siroče.',
    auditFlows: ['proof-matrix'],
    specs: [
      'config-versioning-test-matrix.spec.ts',
    ],
    evidence: [
      { spec: 'config-versioning-test-matrix.spec.ts', test: 'passes for the real module, with every flow mapped and every code named' },
    ],
  },
];

/** What one run of the checker found. Empty lists mean "the table is honest". */
export type ConfigVersioningMatrixVerdict = {
  /** Rows that name a spec file the module does not contain. */
  readonly unknownSpecs: readonly string[];
  /** Anchor proofs whose exact test title is not in the named spec. */
  readonly unknownTests: readonly {
    readonly spec: string;
    readonly test: string;
  }[];
  /** Spec files no row claims - evidence nobody is accounting for. */
  readonly orphanSpecs: readonly string[];
  /** Audit phrases with no row (a sentence the table is supposed to replace). */
  readonly unmappedAuditFlows: readonly string[];
  /** Rows with no claim, no spec or no anchor. */
  readonly emptyRows: readonly string[];
  readonly duplicateIds: readonly string[];
  /** How many spec files the sources carried. */
  readonly specs: number;
};

/** `it('…')`, `it.each([...])('…')`, `test.skip('…')` — including escaped quotes. */
const testTitlePattern =
  /(?:^|[^\w.])(?:it|test)(?:\.(?:skip|only|each\s*\([^)]*\)))?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gmu;

function unescapeTitle(raw: string): string {
  return raw
    .replace(/\\u([0-9a-fA-F]{4})/gu, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\'/gu, "'")
    .replace(/\\"/gu, '"')
    .replace(/\\\\/gu, '\\');
}

/** Every test title a spec file declares, in file order. */
export function parseConfigVersioningTestTitles(source: string): readonly string[] {
  const titles: string[] = [];
  for (const match of source.matchAll(testTitlePattern)) {
    const title = unescapeTitle(match[2] ?? '');
    if (title.length > 0) titles.push(title);
  }
  return titles;
}

export type ConfigVersioningMatrixSource = {
  readonly spec: string;
  readonly source: string;
};

/**
 * The checker. Pure: it takes the sources the spec read from disk, so the test can
 * feed it a table that is wrong on purpose and watch it say so.
 */
export function checkConfigVersioningTestMatrix(
  sources: readonly ConfigVersioningMatrixSource[],
  matrix: readonly ConfigVersioningTestMatrixRow[] = configVersioningTestMatrix,
  auditFlows: readonly { readonly id: string }[] = configVersioningAuditFlows,
): ConfigVersioningMatrixVerdict {
  const byName = new Map(sources.map((entry) => [entry.spec, entry.source] as const));
  const allSpecs = [...byName.keys()].sort();

  const unknownSpecs = new Set<string>();
  const unknownTests: { readonly spec: string; readonly test: string }[] = [];
  const emptyRows: string[] = [];
  const duplicateIds: string[] = [];
  const claimed = new Set<string>();
  const seen = new Set<string>();

  for (const row of matrix) {
    if (seen.has(row.id)) duplicateIds.push(row.id);
    seen.add(row.id);
    if (row.claim.trim().length === 0 || row.specs.length === 0 || row.evidence.length === 0) {
      emptyRows.push(row.id);
    }
    for (const spec of row.specs) {
      if (!byName.has(spec)) {
        unknownSpecs.add(spec);
        continue;
      }
      claimed.add(spec);
    }
    for (const proof of row.evidence) {
      const source = byName.get(proof.spec);
      if (source === undefined) {
        unknownSpecs.add(proof.spec);
        continue;
      }
      if (!parseConfigVersioningTestTitles(source).includes(proof.test)) {
        unknownTests.push({ spec: proof.spec, test: proof.test });
      }
    }
  }

  const mappedFlows = new Set(matrix.flatMap((row) => row.auditFlows));
  const unmappedAuditFlows = auditFlows
    .filter((flow) => !mappedFlows.has(flow.id))
    .map((flow) => flow.id);

  return {
    unknownSpecs: [...unknownSpecs].sort(),
    unknownTests,
    orphanSpecs: allSpecs.filter((spec) => !claimed.has(spec)),
    unmappedAuditFlows,
    emptyRows,
    duplicateIds,
    specs: allSpecs.length,
  };
}

/**
 * Codes the module can answer with that **no spec names** — neither by constant nor
 * by literal. An empty list is the only acceptable answer: a code nobody names can be
 * renamed, merged or deleted without a single red test.
 */
export function unprovenConfigVersioningErrorCodes(
  sources: readonly ConfigVersioningMatrixSource[],
  codes: Readonly<Record<string, string>>,
): readonly string[] {
  const haystack = sources.map((entry) => entry.source).join('\n');
  return Object.entries(codes)
    .filter(([, literal]) => !haystack.includes(literal))
    .map(([name]) => name)
    .sort();
}
