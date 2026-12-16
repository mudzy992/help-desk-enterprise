# Faza 2 — Zajednički target, invocation i operator audit

**Status (2026-10-29):** shared target/invocation/operator audit i action-schema v2 su lokalno implementirani. Dedicated checkpoint API sada veže registered command/version, target fingerprint, input digest i transaction-derived continuation-boundary state digest, uz started/checkpoint/terminal audit events. `config-version-snapshots backfill` je prvi production CLI call-site u radnom stablu; ostali CLI call-sites još ne predaju manifest kroz shared store ili koriste svoj domain-specific checkpoint. Real PostgreSQL/CI dokaz nije izvršen, pa acceptance ostaje otvoren.

## Predloženi API ugovor

- Jedan shared parser/command definition sa zatvorenim dozvoljenim flagovima; nepoznat ili dupliran flag je refusal. `--apply` se ne aktivira iz environment variablea.
- `resolveCliTarget` traži eksplicitni environment za komande kojima je target bitan, parsira samo PostgreSQL host/port/database i računa fingerprint bez userinfo/query secret dijelova. `formatCliTarget` mora biti siguran za stdout.
- `resolveCliInvocation` daje typed invocation (command, declared target, dry-run/apply, remove/destructive mode, reason, operator, expected confirmation) prije kreiranja DB clienta.
- Mutirajući operatori se razrješavaju na aktivan, neanonimizovan ADMIN/SUPER_ADMIN račun i audit red nosi njegov stvarni `actorUserId`; free-text operator sam nije dokaz. Bootstrap/system exceptions, ako ih Faza 1 odobri, imaju zaseban zatvoren caller contract.
- Potvrda je vezana najmanje za command + environment + target fingerprint; produkcijski apply dodatno zahtijeva allow-production gdje to command matrix dopušta. `ensure-e2e-actors` nema production override.
- Read-only i dry-run putevi ne pišu niti skrivaju write pod `--dry-run`; W1.5 dry-run semantika (bez audit reda i bez bilo kakvog DB mutation poziva) ostaje referenca.

## Operator audit

- Ponovno koristiti `cli.command.executed` / `cli_command` i postojeći globalni audit chain.
- `started` fail-closed red se upisuje prije prvog business writea. Action-schema v2 dozvoljava `commandVersion`, `operationId`, `inputManifestDigest`, `beforeManifestDigest`, `afterManifestDigest` i numeric checkpoint sequence/cursor uz postojeći target fingerprint/outcome/counts. Version se čita iz manifest-a; target fingerprint ostaje zasebno polje.
- Canonical digest helper prima samo deterministički JSON-safe manifest; raw input se ne zapisuje. `runCliCommandWithAudit` računa digest kad caller preda safe input manifest/digest; novi `config-version-snapshots backfill` računа safe digest za page size i selector direktno u checkpoint API-ju. Ostali wrapper callers još ne predaju input manifest, pa action-schema v2 slotovi sami po sebi ne dokazuju njihovu input/target vezu za resume.
- Action-schema v2 validator sam provjerava digest/sequence/numeric cursor, ali nije storage. `cli-operation-checkpoints.ts` dodaje durable head/event rows, DB-time claim/fencing i atomarnu chunk+event+audit transakciju. `config-version-snapshots backfill` je prvi production CLI call-site u radnom stablu koji koristi API; real-PostgreSQL execution ostaje otvoren.
- Zatvoreni allowlist i action-schema version 2 se testiraju kroz pravi `prepareAuditEntry` (ne mockovati ga); tests reject unknown metadata and ensure raw manifest values never enter audit.
- Greška prije prvog writea = nula promjena. Greška poslije chunkova = poštene committed counts/checkpoint i ne-terminalan ili failed status; ne pisati `completed` za nepotpun posao.

## Testovi

- Matrica bez DB-a: target absent/invalid/mismatch, URL sa secret query/userinfo, non-Postgres scheme, unknown/duplicate flags, dry-run, missing/short reason, missing/inactive/anonymized/non-admin operator, confirmation mismatch, production without allow, allowlist bypass attempt.
- Negativni testovi potvrđuju da refusal nastaje prije konstrukcije Prisma/Redis klijenta i prije ijednog mutating calla.
- Audit schema testovi odbijaju nove/PII polja, validiraju završni manifest digest i čuvaju W1.5 `started`/`completed` ponašanje.
- W1.5 integration test `assets-demo-inventory` ostaje zelen bez promjene hard-delete atomicity/idempotency semantike.