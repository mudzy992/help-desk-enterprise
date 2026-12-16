# Faza 4 — Adoption po komandi i production exclusion

**Status:** adoption i production exclusion su djelimično implementirani i statički provjereni; Docker image/runtime probe i stvarni E2E target/provisioning run još nisu izvršeni.

## Adoption

- Uvesti zajednički guard u sve mutirajuće operational CLI-je iz odobrene Faze 1 matrice. Početni pregled obuhvata `assets-seed-demo` (W1.5 baseline), `ensure-e2e-actors`, `apply-settings`, `assets-import`, `install-rerun`, write subcommands u `secrets`, `privacy-replay`, `rekey-asset-licenses`, `seed-default-role-permissions`, `reset-mfa`, `assets-directory-sync`, `settings-secret-inventory --apply`, `config-package import`, `config-version-snapshots backfill`, `change-log-retention seal/purge`, `change-log-integrity checkpoint` i `db:seed` bootstrap path. Faza 1 može ih klasifikovati kao read-only/atomic/exception uz eksplicitne razloge.
- Zamijeniti duplirane argument parsere jednim helperom samo gdje to ne mijenja command/domain semantics; postojeći reason validation, idempotency, CAS, legal hold i database business-rule zaštite ostaju.
- Za inventory/report/verify/export-only komande priložiti target fingerprint i read-only mode u output gdje sigurno, ali ne tražiti administrativnog operatora samo zato što koriste DB.
- Postojeće domen-specific checkpoint komande (`change-log-integrity`, `change-log-retention`) zadržavaju svoj postojeći chain/checkpoint ugovor i koriste shared invocation/budget contract bez dupliranja checkpoint storage-a.
- `db:seed` se integriše samo po odobrenoj bootstrap/system actor politici. Seed client/common pool, timeout/metrics/startup wiring ostaju isključivo `BA-xcut-32` / W1.21.

## `ensure-e2e-actors` production zabrana

- Dodati ne-bypassable production refusal prije DB/Redis clienta za `NODE_ENV=production` i target čiji je deklarisani environment `production`; odbiti i sve policy/MFA/account override kombinacije. Negativni test mora dokazati refusal i uz `E2E_ALLOW_REAL_ACCOUNTS`, `--allow-policy-violation`, `--reset-mfa` i sve ostale override-e uključene. Ni `--allow-production` ne važi za ovaj command.
- Production runtime artefakt mora izostaviti test-only actor provisioning executable i svaki runnable alias. Docker/container contract test čita stvarni build/output contract i pada ako se CLI ponovo nađe u runtime imageu.
- Prije W1.17 `.github/workflows/ci.yml` je radio `docker exec` u udaljeni backend container nakon SSH DB tunnela. Implementacija je uklonila actor provisioning iz tog runtime puta i premjestila opt-in komandu na runner/test-only put iza API target attestation, pinova i tunelske provjere; `cli:safety:check` statički provjerava redoslijed i odbija `docker exec` provisioning. To još nije live CI/E2E dokaz da API/UI/DB čine izolovan, disposable stack. Ne koristiti production-equivalent read-only inventory target niti smatrati tunnel/dedicated E2E email dokazom da je baza neprodukcijska. Ako stvarni target ne može biti potvrđen, opt-in provisioning mora ostati disabled/fail-closed prije writea — bez fallbacka na production `docker exec`. Sačuvati `--stdin` password prenos, nikad password u argv, shell history, CI annotation ili artifact.
- E2E integration guard testira da opt-in provisioning i dalje funkcioniše samo u označenom test pathu, dok production image nema komandu; ordinary E2E actor sign-in tok ostaje nepromijenjen.

## Regression granice

- Ne uklanjati `assets-seed-demo` W1.5 typed confirmation/operator/audit niti mijenjati `cli.command.executed` u generički best-effort log.
- Ne dodavati seed client, pool/metrics, Nest startup validation ili `common/database` instrumentation promjene: to je `BA-xcut-32`.
- Ne širiti na web UI, API route authorization ili nepovezani domain audit nalaz.