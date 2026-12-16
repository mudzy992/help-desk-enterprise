# E2E: pad zbog nedostupnog stacka i trijažni mirror

Ovaj runbook pokriva dvije stvari koje su se prvi put srele u **dnevnom CI runu
`47628140588` (2026-12-06)** i koje se ne smiju ponovo dijagnostikovati od nule:

1. `E2E critical flows` padne jer **stack nije dostupan** (nije regresija koda);
2. `E2E triage mirror` padne **uz** njega, jer odsječeni run nema `results.json` —
   to je bila greška našeg alata, ne stacka.

## 1. Šta se dogodilo 2026-12-06

| Vrijeme (UTC) | Događaj | Dokaz |
| --- | --- | --- |
| 08:29:25 | `schedule` CI run `47628140588` na `fd5b6458` | run lista |
| 08:53:41.829 | prvi neuspjeli `GET https://api.desk.ba101.top/health` | `stack-watch.json`, anotacija joba `146016289330` |
| 08:53–09:13 | connect timeout na `api.desk.ba101.top:443` (`UND_ERR_CONNECT_TIMEOUT`, 10 s) — API nedostupan sa runnera | `error-context.md` u artifactu, check-run `E2E failure summary TEMP (run 47628140588)` |
| 09:13:52.211 | posljednji neuspjeli probe; 7 od 60 probea palo u 2 epizode | `stack-watch.json` |
| ~09:14 | **watchdog zaustavio Playwright** nakon 4 uzastopna neuspjeha; ostatak specova nije ni pokrenut | anotacija joba |
| 09:14:20 | `E2E triage mirror` run `47632029706` crven: publish korak čitao `report/results.json` kojeg nema | stepovi joba `146026547175` |
| 13:50:59–13:59:29 | **drugi incident istog dana**: 10 od 42 probea palo u 5 epizoda, watchdog opet zaustavio run (PR run `47656632202`, job `146105997163`) | anotacija joba |

Zeleni su bili `Detect changes`, `Backend build + test`, `Backend PostgreSQL + Redis
integration`, `Frontend build + test`, `Docs guard`, `Backend container + supply chain`;
crveni su bili `E2E critical flows` i posljedično `CI gate`. **Kod u repou nije bio
uzrok**: nijedan test osim E2E-a nije pao, a E2E specovi su padali na mreži
(`NETWORK GET /settings failed: … Connect Timeout Error`), ne na aserciji.

Uz to je u istom prozoru zabilježen **jedan `409 CONFIG_SNAPSHOT_CORRUPTED`** u
`09-config-ops.spec.ts` (`POST /config-versions/:id/shadow`) — vidi §4.

## 2. Šta uraditi kad `E2E critical flows` padne

1. Otvori run i pročitaj **anotacije** joba (`gh run view --job <id>`); ako piše
   `E2E stack unavailable (infrastructure, not a code regression)`, ne traži krivca u
   kodu.
2. Uporedi prozor iz anotacije (`firstAt`–`lastAt`) sa **deploy/restart istorijom**
   stacka (Coolify/GHCR, `docker ps`, `compose ps`).
3. Wrapper sada sam napravi **jedan** automatski retry nakon prekida
   (`E2E_STACK_OUTAGE_RETRIES=1`, čeka `E2E_STACK_OUTAGE_RETRY_DELAY_MS=120000`), pa ako
   je stack proradio u međuvremenu run bude zelen bez ičije intervencije. Ako je i retry
   prekinut, stack je nedostupan duže od ~2 minute: `rerun` workflowa
   (`Actions → CI → Run workflow`), bez izmjene koda.
4. Ako prozor **nije** pokriven deployem, to je stvarna nedostupnost: tada se gleda
   `/health` semantika, `restart` policy i resursi kontejnera (runbook
   [`ALERTS.md`](ALERTS.md), [`pg-pool-saturation.md`](pg-pool-saturation.md)).
5. `E2E_STACK_WATCHDOG=off` postoji, ali **nije** odgovor: bez watchdogs run traje
   ~45 min i prijavi 18 crvenih testova koji opisuju istu nedostupnost.

## 3. Triage mirror: ugovor

`E2E triage mirror` je jedini čitač artifacta palog runa (sandbox ne vidi GitHub blob
storage). Njegov publish korak sada ide kroz
[`scripts/build-triage-mirror-summary.mjs`](../../scripts/build-triage-mirror-summary.mjs)
i **nikad ne pada** zato što artifact nešto ne sadrži:

| Stanje artifacta | Šta mirror objavi |
| --- | --- |
| `results.json` postoji | po testovima: fajlovi, statistika, pali i preskočeni testovi (kao prije) |
| nema `results.json`, ima `stack-watch.json` | probe timeline (API, probe, epizode, prozor, `aborted`) + rečenicu da suite nije završio |
| nema ni jedno | eksplicitno „nedostaje i `stack-watch.json`”; upućuje na log runa |
| `results.json` ne može da se parsira | „postoji ali nije čitljiv”, nikad „nema palih testova” |
| summary > 60 000 znakova | skraćuje se (GitHub odbija `output.summary` > 65 535 sa 422) |

Testovi: `scripts/build-triage-mirror-summary.test.mjs` (7 testova). Pokreću se u
`Docs guard` jobu i u samom mirror workflowu, prije publish koraka.

Discovery korak preskače runove bez `playwright-report` artifacta i za njih upiše
`neutral` check-run — tako se isti run ne pokušava beskonačno.

## 4. Otvoreni signal: `CONFIG_SNAPSHOT_CORRUPTED` u istom prozoru

U runu `47628140588`, `09-config-ops` je dva puta (original + retry) dobio
`409 CONFIG_SNAPSHOT_CORRUPTED` na verziji koju je sam kreirao nekoliko sekundi prije
(`POST /config-versions/:id/shadow`). To **nije** mrežna greška: odgovor nosi
`requestId`, dakle aplikacija je odgovorila.

Činjenice koje znamo:

- prvi put zabilježeno u zadnjih ~25 runova (pretraga `output.summary` svih
  `E2E failure summary TEMP` i `E2E triage mirror v2` check-runova);
- `context` sa `expectedHash`/`actualHash`/bajtovima **nije** stigao u E2E poruku —
  `ApiRequestError` ispisuje samo `details`, pa sljedeća pojava ne bi bila ništa
  čitljivija;
- hash se piše u istom `INSERT`-u kao i snapshot (`create-config-version-row.ts`), a
  čita kroz Prisma `findUnique`; round-trip kroz JSONB je pokriven integracionim
  testovima i zelen je, pa „korumpirano odmah nakon kreiranja” traži ili mutaciju reda
  između dva poziva, ili serializacijsku razliku zavisnu od sadržaja.

**Uzrok je utvrđen (2026-12-06).** Detalji su došli iz `details.context` (vidi §6): verzija
**232** je bila **ACTIVE** red, `expectedBytes === actualBytes === 60939`, a hashovi različiti
(`470d8608…` vs `f3b1bdd3…`). To je `entitySetHash` kataloga — ista dužina, drugi sadržaj.
`persistActivatedConfigVersion` je promovisao kandidata sa `snapshot: appliedSnapshot` (apply
materijalizuje katalog/šablone) i **nije** preračunao `snapshotHash`/`snapshotBytes`, pa je
ACTIVE red prestao da odgovara sam sebi; `shadow` provjerava ACTIVE red kao baseline, zato je
svaki sljedeći `POST /config-versions/:id/shadow` vraćao 409. Popravka i dokazi:
[`438`](../docs/backend/implementation/438-w367b-activation-keeps-its-fingerprint.md).

## 5. Rerun poslije ovog runa

Pošto je uzrok nedostupnost stacka, ispravan potez je **rerun** `CI` workflowa za
`master` (ili novi `schedule` ciklus) i provjera da `E2E critical flows` i `CI gate`
budu zeleni. Tek tada se prelazi na sljedeći paket.

## 6. Šta je promijenjeno u ovom ciklusu (i čime je dokazano)

| Promjena | Fajl | Dokaz |
| --- | --- | --- |
| Mirror više ne pada na odsječen run: summary se gradi iz `results.json`, inače iz `stack-watch.json`, inače eksplicitno „nema ni jedno”; cap na 60 000 znakova | `scripts/build-triage-mirror-summary.mjs` | `scripts/build-triage-mirror-summary.test.mjs` — 7 testova |
| Test builderа ide u `Docs guard` job i u sam mirror workflow (prije publish koraka) | `.github/workflows/ci.yml`, `.github/workflows/e2e-triage-mirror.yml` | `node --test scripts/build-triage-mirror-summary.test.mjs` u oba workflowa |
| Standardni error envelope više ne odbacuje `context` — strukturirano objašnjenje refusal-a dolazi kao `details.context` | `backend/src/common/request-context/format-error-response.ts` | `format-error-response.spec.ts` (+2 testa), `src/common/request-context` 11 suita / 46 testova |
| Provjera: `config-versioning` + `settings` + `privacy` nisu dirnuti novim poljem | — | 121 suita / 715 testova zeleno |
| Prekinut run se **jednom automatski ponavlja**; odluku nosi retry, a `stack-watch.json` čuva `attempts[]` i prozor ispada | `e2e/scripts/run-e2e.mjs` (`readRetryPolicy`, `shouldRetryAfterAbort`, `runSuiteAttempts`) | `e2e/scripts/run-e2e.test.mjs` — 13 testova (+5) |
| Aktivacija upisuje fingerprint onoga što je zaista upisala (ACTIVE red više ne može postati „corrupt") | `backend/src/modules/config-versioning/persist-activated-config-version.ts` | `persist-activated-config-version.spec.ts` (+2), `config-version-activation.integration.spec.ts` (+2, PostgreSQL) |

`details.context` je aditivan: `code`, `message` i `details` zadržavaju značenje, a klijent koji
zna samo `code`/`message` ne vidi razliku. Bez toga bi sljedeći `CONFIG_SNAPSHOT_CORRUPTED`
opet stigao kao `details: {}`, bez verzije i bez hashova.

## 7. Zašto retry, a ne „blaži" watchdog

Watchdog je ostao isti (4 uzastopna neuspjeha × 15 s). Popuštati prag značilo bi pustiti
Playwright kroz stvarnu nedostupnost i dobiti 18 crvenih testova koji opisuju istu stvar.
Retry napada ono zbog čega je run bio crven iako proizvod nije: stack se vratio za
nekoliko minuta (oba incidenta 2026-12-06). Zato:

- prekinut run se ponavlja **jednom**, poslije 2 minute;
- ako je i retry prekinut, run je crven i anotacija ostaje tačna;
- `aborted: false` + `outage` u `stack-watch.json` (uspješan retry) daje **warning**
  „stack je bio nedostupan, testovi su ipak odlučili”, a ne tišinu.

## 8. Popravka aktive verzije sa pogrešnim fingerprintom

Simptom: `GET /config-versions` pokazuje `snapshotIntegrity: "corrupt"` na ACTIVE redu, a
`POST /config-versions/:id/shadow` vraća `409 CONFIG_SNAPSHOT_CORRUPTED` sa
`details.context.expectedBytes === actualBytes`. To je posljedica starog write puta
(W3.67b), ne upada — ali se **ne popravlja** prepisivanjem hasha: time bi dokaz nestao.

Postupak (jednom, poslije deploya popravke):

1. `GET /health` mora vratiti `commit` koji sadrži popravku.
2. Snimi novu verziju iz živog stanja: `POST /config-versions` sa `{"releaseNotes": "..."}`.
3. `POST /config-versions/:id/validate`.
4. Aktiviraj je sa razlogom (`Activate` u UI, ili `POST /config-versions/:id/activate`).
   Aktivacija **ne čita** snapshot prethodnika, pa otrovani red ne blokira ovaj korak —
   samo prestaje biti `ACTIVE`.
5. Provjeri: `OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh config-version-snapshots verify` i dalje prijavljuje stari red kao
   `corrupt` (to je tačno: sadržaj mu se promijenio bez prsta), ali novi ACTIVE red je `ok`
   i `shadow` ponovo prolazi. Stari red ostaje kao dokaz i ne koristi se.

Ako je shadow gate uključen (`private.configVersioning.shadowMode.requireAcceptedRun`),
prije aktivacije pusti `POST /config-versions/:id/shadow` za novu verziju — sada prolazi jer
je baseline ACTIVE red ispravan.
