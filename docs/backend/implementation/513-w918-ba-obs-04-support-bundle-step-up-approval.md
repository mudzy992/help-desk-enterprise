# W9.18 — `BA-obs-04` (P1): four-eyes, vremenski ograničen support-bundle export

**Datum:** 2026-10-29<br>
**Stanje:** **prihvaćeno i zatvoreno.** PR [#256](https://github.com/mudzy992/help-desk-enterprise/pull/256) je mergean na `master` kao `823a1fda2feac723de18b2237d47b846a0e7167a`; kodni head `d9639d1b4e8b0b847acfee279bec6c12fe237f85` prošao je CI [`52246538168`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538168) i Perf [`52246538167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538167). Puni push CI [`52267845816`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52267845816), attempt 3, prošao je; E2E sažetak je **28 passed / 0 failed / 0 flaky / 0 skipped**. Izolovani spec 64 prošao je **1/1** u [runu `52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167); širi odabrani skup s uključenim spec 64 prošao je **21/21** u [runu `52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244). E2E preflight i disposable-target attestation su prošli. Deploy-wait je u oba dispatcha bio `skipped`, pa se ne tvrdi da su testovi dokazano izvršeni na merge SHA-u ili na produkcijskom deploymentu. Korisnik je izričito prihvatio W9.18 i W9.17 na osnovu ovih testnih rezultata.<br>
**Opseg:** samo `BA-obs-04` — ponovna provjera identiteta, razlog, nezavisno odobrenje, tačan opseg i kratko važenje osjetljivog support-bundle izvoza. `BA-obs-03` redakcijska implementacija je zasebno prihvaćena u paketu 512; W9.18 je ne mijenja. `BA-obs-05`–`BA-obs-18` i širi preostali opseg Audit 40 ostaju otvoreni. Nema Prisma schema promjene ni migracije.

## Nalaz i kriteriji prihvatanja

Jedna postojeća SuperAdmin sesija nije bila dovoljna kontrola za globalni osjetljivi export: zahtjev je mogao pokrenuti širok export bez svježe identitetske provjere, obrazloženja, drugog odobravatelja, ograničenog opsega ili kratkog roka. Role/permission provjera sama po sebi nije four-eyes kontrola.

Kriterij za ovaj paket je provediv request → independent approval → single-use download tok, vezan za svježi step-up dokaz i nepromjenjiv request scope. PR CI/Perf sami po sebi nisu korisničko prihvatanje. Završni spec-64 rezultati su sada zabilježeni u §„Spec 64 — komanda i siguran target“: izolovani test 1/1 i širi odabrani E2E skup 21/21 na attested disposable targetu; korisnik je izričito prihvatio W9.17 i W9.18 na osnovu tih runova. Workflow-dispatch provjere ne predstavljaju dokaz produkcijskog deploymenta ili potvrdu target SHA-a van zabilježene attestation; produkcija nije korištena.

## Implementacija

- Dodane su tri server-owned step-up namjene: `support-bundle-export-request`, `support-bundle-export-approval` i `support-bundle-export-download`. Svaka zahtijeva `SUPER_ADMIN` i lokalni SuperAdmin identitet; zahtjev, odobrenje i preuzimanje traže svjež dokaz identiteta.
- Tok koristi različite aktere: requester ne može sam odobriti; approver potvrđuje baš traženi skup sekcija; samo requester može preuzeti odobreni bundle. Download je jednokratan, a potrošen ili istekao zahtjev se ne može ponovo koristiti.
- Razlog ima dužinu **10–500** znakova. Dopuštene sekcije su tačno `configuration`, `audit` i `recent-logs`; opseg se normalizuje, a nevažeće/duplirane vrijednosti odbijaju se fail-closed. Odbijanje opsega koji se ne poklapa s originalnim zahtjevom je konflikt, ne proširenje privilegija.
- Politika: request važi **10 minuta**, approval **5 minuta**, Redis zapis se zadržava **1 sat**, najviše **100** otvorenih zahtjeva ukupno i **50** vraćenih u jednoj listi.
- Kratkoživuće stanje zahtjeva je u Redis-u. Actor lock koristi HMAC identitet; create/transition su atomski Lua koraci, a Redis/secret kvarovi fail-closed. Javni API prikaz ne izlaže Redis ključeve ni MFA dokaz.
- API: `GET /support-bundle/requests` samo lista otvorene zahtjeve; `POST /support-bundle/requests` traži export; `POST /support-bundle/requests/:requestId/approve` odobrava; `POST /support-bundle/requests/:requestId/download` isporučuje jednom. Mutirajuće rute su POST i odgovori su `Cache-Control: no-store`. Legacy `GET /support-bundle` nije registrovan.
- Arhiva dozvoljava samo manifest, config snapshot, audit export i recent logs. Config snapshot postavke su ograničene na sedam odobrenih observability policy ključeva; strukturne sekcije biraju se zasebnim selectorom. To ne zatvara širi nalaz `BA-obs-05` niti mijenja W9.17 redakcijski serializer.
- Administrativni UI sada vodi korisnika kroz zahtjev, pending approval, odobrenje i jednokratno preuzimanje. E2E spec 64 proširen je da provjerava four-eyes tok i zadržava recent-log redaction assertion. E2E spec-selection map nije mijenjan. Config-apply dijagnostika više ne pokušava neprimjetno pozvati uklonjeni legacy GET export; traži se eksplicitan zahtjev i nezavisno odobrenje.

## Direktni testni dokaz

- Ciljani support-bundle Jest skupovi: **3 suitea / 19 testova passed**; pokrivaju policy, service tok, kontroler i request-store scenarije.
- Regresije uključuju nedozvoljen razlog/opseg, requester self-approval, različit i isti actor, scope mismatch, istekao/potrošen request, pogrešnog download aktera, step-up i fail-closed Redis/audit grane.
- Redis integration suite koristi dva odvojena klijenta za shared state, atomic transition i cross-replica approval ponašanje; finalni CI PostgreSQL + Redis integration job je prošao.
- E2E helper/unit, E2E TypeScript i spec-selection provjere prošle su lokalno. Spec 64 nije bio izvršen u prvom kodnom PR runu; završni post-merge master dispatch rezultati i korisnička odluka evidentirani su u završnom acceptance closeoutu ispod.

## CI, Perf i lokalni gateovi

Kodni head `d9639d1b4e8b0b847acfee279bec6c12fe237f85`:

- CI [`52246538168`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538168) — **success**: Backend build/test, PostgreSQL + Redis integration, Frontend build/test, container + supply chain, Docs guard, E2E critical flows i CI gate.
- Perf [`52246538167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538167) — **success**.
- PR E2E critical-flows check je green, ali korak `Wait for the merged revision to be deployed` je bio `skipped` u pull requestu. To **nije** deploy-gated spec-64 acceptance.
- Uslovni poslovi `Disable email channel`, AppSetting repair, read-only/settings inventory i E2E install wizard bili su `skipped`; nisu računati kao passed testovi.
- Raniji CI [`52245203174`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52245203174) pao je zbog zastarjelog metric-cardinality očekivanja (514 naspram 516 normalizovanih routeova) i Prettier formata u dva frontend fajla. `d9639d1` je uskladio budžet/test i format; ciljani metric testovi **3/3**, `metrics:cardinality:check` i frontend `format:check` su zatim prošli lokalno.
- Prije ovog dokumentacijskog follow-upa, backend build/lint/Jest; frontend build/Vitest/i18n (496 fajlova / 2.036 testova); integration harness; selector/scope testovi i wiring manifest (**99 controllera / 645 ruta**) bili su passed na kodnom headu.
- Prethodni, pre-acceptance docs checkpoint imao je lokalni `node scripts/check-docs-content.mjs` i docs guard tests (**9/9**) passed; findings traceability tada je bio **700/700, 498 zatvoreno / 202 otvorena**, checker tests **24/24**. To je historijski broj prije ove acceptance odluke; nakon zatvaranja W9.17/W9.18 aktuelni zbir je **500 zatvoreno / 200 otvoreno**. Nakon ove sinhronizacije traceability guard je prošao 700/700 (500/200, registar usklađen), traceability testovi 24/24, Docs guard 32/8/10, Docs testovi 9/9 i `git diff --check`; zbirni dokaz je u [službenom izvještaju W9.13–W9.18](../IZVJESTAJ-W9.13-W9.18.md).
- Puni push CI [`52267845816`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52267845816), attempt 3 na merge SHA-u, završio je **success**. Frontend/backend, container/supply-chain, Docs guard, E2E critical flows i CI gate prošli su; E2E je **28/28**, a conditional poslovi, uključujući install-wizard E2E, bili su `skipped`.

PR #256 je već mergean na `master`; naredni korak ovdje je završiti i provjeriti sinhronizaciju dokumentacije, ne tražiti novi merge za već spojeni PR.

## Spec 64 — prihvaćeni rezultat, komanda i siguran target

Podržana Playwright komanda, iz direktorija `e2e/`, nakon `npm ci`, instalacije Chromiuma i lokalnog popunjavanja `e2e/.env` prema `e2e/.env.example`:

```sh
npm run test -- tests/64-support-bundle-recent-request-log.spec.ts --retries=0
```

**Rezultat i odluka:** [izolovani workflow dispatch `52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167) završio je **1 passed / 0 failed / 0 flaky / 0 skipped**. [Dispatch `52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244) izvršio je selektovani skup `50,54,55,56,57,58,59,60,63,64` i završio **21 passed / 0 failed / 0 flaky / 0 skipped**; spec 64 je bio uključen. E2E preflight i disposable-target attestation u tim runovima prošli su; deploy-wait je u oba bio `skipped`, pa se ne potvrđuje da je cilj izvršio merge SHA. Korisnik je izričito prihvatio W9.17 i W9.18 na osnovu ovih rezultata.

Prethodni [run `52275783817`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52275783817) prekinut je watchdogom nakon višestrukih `/health` timeouta s GitHub runnera; nije nastao `results.json`. Kontekst `page/context/browser closed` i `EPIPE` za spec 54 posljedica je prekida, ne potvrđena funkcionalna greška. Uspješni kasniji runovi su konačni testni rezultat. Workflow-dispatch runovi ne dokazuju produkcijski deployment niti da je produkcija bila testni cilj.

`e2e/.env` mora usmjeravati `E2E_API_URL` i `E2E_BASE_URL` na isti deployed test stack i sadržavati tačan `E2E_TARGET_ID` i 12-hex `E2E_TARGET_DATABASE_FINGERPRINT` koji odgovaraju `/health/e2e-target`; postavi i disposable SuperAdmin test aktera. Za MFA reset/ponovno enrolovanje global setupu treba ili siguran, isti testni `DATABASE_URL` ili unaprijed poznat `E2E_SUPERADMIN_TOTP_SECRET`/`.auth/mfa.json`. Ne šalji vrijednosti secreta u chat.

**Ne pokretati ovu komandu protiv stvarne produkcije.** Testni backend mora eksplicitno attestovati `disposable: true` i `environment: development`, `staging` ili `test`, uz podudaranje target ID-a i DB fingerprinta. Produkcijski/neoznačeni target vraća odbijanje prije testnih mutacija. Global setup može mijenjati instalacijske/testne račune i stanje najava/timera; spec kreira dva privremena SuperAdmina, šalje request/approval/download i briše testne aktere u cleanupu. Acceptance je završen na osnovu navedenih attested testnih runova i eksplicitne korisničke potvrde; testni result nije tvrdnja o produkcijskom deploymentu.

## Registar, rollout i sljedeći korak

- Zatvoreni ovim paketom: **`BA-obs-04` (W9.18)**. Zajednički spec-64 acceptance zatvara i `BA-obs-03` (W9.17); implementacije ostaju odvojene.
- Nakon sinhronizacije: **500 zatvoreno / 200 otvoreno / 700 ukupno**; Val 9 **19 zatvoreno / 52 otvorena / 71 ukupno** (8 P1 / 30 P2 / 14 P3). `BA-obs-05`–`BA-obs-18` ostaju otvoreni.
- Nema DB migracije ni produkcijske konfiguracijske promjene. Ne mijenjati CI threshold niti E2E target attestation da bi se test pustio na produkciju.
- Sljedeći paket: **W9.19 — `BA-obs-05` (P2)**, dedicated config-snapshot allowlist i invariant za isključenje tajni; oba prethodna acceptance gatea su sada razriješena.
