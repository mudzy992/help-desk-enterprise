# W9.23 — `BA-obs-09` (P2): maksimalno zadržavanje i recent-log window

## Status

**Zatvoreno odlukom vlasnika uz eksplicitnu dokaznu granicu.** Korisnik je odobrio maksimum od **30 dana** za persisted `RecentRequestLog` i **24 sata / 1.440 minuta** za recent-log prozor support bundlea, te izričito prihvatio nastavak bez lokalnog PostgreSQL acceptancea. Integration test je dodat i registrovan za CI, ali lokalno nije izvršen; **ne tvrdi se stvarni DB prolaz**. `AuditLog` ostaje pod postojećom Privacy Retention politikom; ovaj paket ne mijenja audit purge executor ni politiku brisanja.

## Opseg i implementacija

- `maxRequestLogRetentionDays = 30` je zajednički hard cap. `RecentRequestLogBuffer` i `RecentRequestLogStore` odbijaju retention van `[1, 30]`; setting zadržava zadanu vrijednost od 14 dana.
- Setting `supportBundleRecentLogsMinutes` i `parseSupportBundleConfiguration` prihvataju samo cijeli prozor `[1, 1.440]` minuta, sa zadanih 60 minuta. Export računa `since` iz validirane konfiguracije; test na request/read boundaryju potvrđuje tačan 24-satni cutoff koji se šalje `RecentRequestLogStore.streamSince`.
- Novi `RecentRequestLogRetentionService` primjenjuje postavku pri application bootstrapu i osvježava je svakih 60 sekundi. Politika se primjenjuje na procesni buffer i bazu bez čekanja na support-bundle request. Neispravna spremljena vrijednost vraća se na siguran 14-dnevni default; greška čitanja postavke čuva posljednju primijenjenu politiku i dopušta sljedeći refresh pokušaj.
- `RecentRequestLogStore.applyRetentionDays()` odmah poziva pruning isteklih i prekomjernih redova. Support-bundle service više ne postavlja retention kao per-export side effect.
- Uklonjen je neefektivni duplikat `private.observability.auditRetentionDays` iz setting key-a i Observability definicije/konfiguracije. Support-bundle snapshot sada koristi postojeći `private.privacy.retention.auditDays`. Kanonski privacy setting ostaje default `0` (disabled), minimum `365` dana; postojeći privacy deletion executor i način primjene nisu izmijenjeni.
- W9.20 audit-export granica od 31 uključivog datuma ostaje samo date-range ograničenje izvoza, a ne politika retentiona.

## Dokaz i pokrivenost

| Ugovor | Testni dokaz | Lokalni rezultat |
|---|---|---|
| 30 dana je dopušten maksimum za stored recent logs; 31 i veća vrijednost se odbijaju. | Buffer/store i setting boundary testovi. | Passed. |
| 24 sata je dopušten maksimum request recent-log prozora; 1.441 minuta se odbija. | Setting/parser boundary testovi plus `SupportBundleService` request/read cutoff test. | Passed. |
| Promjena settinga se primjenjuje van izvoza i pokreće DB cleanup. | `RecentRequestLogRetentionService` startup/refresh/fallback testovi; store test provjerava tačan cutoff pri `applyRetentionDays(30)`. | Passed. |
| PostgreSQL briše 31-dnevni red, a zadržava 29-dnevni red bez support-bundle requesta. | `recent-request-log.store.integration.spec.ts` upisuje oba reda i poziva `applyRetentionDays(30)`; suite je registrovan u CI-jevom isolated PostgreSQL runneru. | Integration harness **39/39** potvrđuje registraciju. Test je lokalno **skipped** jer `PRIVACY_IT_DATABASE_URL` nije postavljen; stvarni DB rezultat nije potvrđen i ostaje eksplicitna, korisnički prihvaćena neblokirajuća granica. |

Lokalna fokusirana komanda `npm test -- --runInBand src/modules/observability src/common/request-context src/modules/settings/observability-settings.spec.ts` prošla je **32 suite / 168 testova**, uz **5 skipped integration suiteova / 8 skipped testova**. `npm run build`, `npm run lint` (ESLint sa `--max-warnings=0`) i `npm run wiring:check` prošli su; wiring je prijavio **99 controllera / 645 ruta**. `npm run test:integration-harness` prošao je **39/39**, uključujući provjeru da nijedan PostgreSQL integration spec nije izostavljen iz CI runnera. `npm run audit:traceability` prošao je **700/700** (505 zatvoreno / 195 otvoreno), traceability guard tests **24/24**, Docs-content **32 stranice / 8 prevoda / 10 provjera**, te frontend `i18n:check` (**9.642 ključa, bs/en parity**) i ciljanu Prettier provjeru oba locale fajla. Playwright discovery za spec 64 uspješno je naveo jedan test; browser E2E nije lokalno pokrenut jer nema E2E env konfiguracije ni attested disposable targeta. Nema stvarnog PostgreSQL rezultata; korisnik je izričito prihvatio taj lokalni skip kao neblokirajući. PR CI/Perf i post-merge/deployment dokazi još nisu dio ovog closeout zapisa.

## Zadržavanje audit loga i granice

`AuditLog` nije `RecentRequestLog`. Period od 30 dana primjenjuje se samo na operativne request-log redove. Auditing ostaje pod Privacy Retention postavkom `private.privacy.retention.auditDays` i postojećim purge pravilima. Nema Prisma schema promjene ni migracije.

## Dokumentacijsko poravnanje

W9.23 je poravnat sa kanonskim statusnim izvorima: `BACKEND-FINDINGS-REGISTER.md`, `BACKEND-IMPLEMENTATION-MASTER-PLAN.md`, `EXECUTION-PLAN-HISTORY.md`, `EXECUTION-PLAN-REMAINING.md`, `audits/40-observability.md`, `audits/README.md`, `backend-findings-plan.json` i W9.22 paketom [517](517-w922-ba-obs-08-support-bundle-get-prefetch-csrf.md). W9.22 ostaje zatvoren. `BA-obs-09` je zatvoren po korisničkoj odluci uz zabilježeno da lokalni PostgreSQL test nije izvršen i da stvarni DB rezultat nije potvrđen.

**Sljedeći korak:** landati closeout kroz PR. PostgreSQL integration spec ostaje registrovan za CI kao dodatna provjera, ali njegova lokalna nedostupnost nije uslov za zatvaranje `BA-obs-09` po korisničkoj odluci; W9.24 (`BA-obs-10`) je naredni paket.