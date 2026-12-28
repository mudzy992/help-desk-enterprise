# W9.18 — `BA-obs-04` (P1): four-eyes, vremenski ograničen support-bundle export

**Datum:** 2026-10-29<br>
**Stanje:** **implementirano; acceptance ostaje otvoren.** PR [#256](https://github.com/mudzy992/help-desk-enterprise/pull/256) sadrži kodni commit `d9639d1b4e8b0b847acfee279bec6c12fe237f85`; CI [`52246538168`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538168) i Perf [`52246538167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538167) prošli su na tom kodnom headu. Dokumentacijski closeout je dio istog PR-a i njegov finalni PR-head CI/Perf moraju ostati zeleni prije mergea. Nema prijavljenog korisničkog rezultata za spec 64; `BA-obs-04` se ne označava prihvaćenim.<br>
**Opseg:** samo `BA-obs-04` — ponovna provjera identiteta, razlog, nezavisno odobrenje, tačan opseg i kratko važenje osjetljivog support-bundle izvoza. `BA-obs-03` redakcijska implementacija ostaje u PR-u #255/paketu 512; ovaj paket je ne mijenja. `BA-obs-05`–`BA-obs-18` i Audit 40 §18 ostaju otvoreni. Nema Prisma schema promjene ni migracije.

## Nalaz i acceptance

Jedna postojeća SuperAdmin sesija nije bila dovoljna kontrola za globalni osjetljivi export: zahtjev je mogao pokrenuti širok export bez svježe identitetske provjere, obrazloženja, drugog odobravatelja, ograničenog opsega ili kratkog roka. Role/permission provjera sama po sebi nije four-eyes kontrola.

Acceptance za ovaj paket traži provediv request → independent approval → single-use download tok, vezan za svježi step-up dokaz i nepromjenjiv request scope. Pozitivan PR CI/Perf nije korisnički deployment acceptance. Spec 64 ostaje kapija za korisnički izvještaj nakon deploya na **attestovanom disposable testnom targetu**; rezultat se ovdje ne pretpostavlja.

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
- E2E helper/unit, E2E TypeScript i spec-selection provjere prošle su lokalno. Spec 64 **nije izvršen kao acceptance u ovom zadatku**.

## CI, Perf i lokalni gateovi

Kodni head `d9639d1b4e8b0b847acfee279bec6c12fe237f85`:

- CI [`52246538168`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538168) — **success**: Backend build/test, PostgreSQL + Redis integration, Frontend build/test, container + supply chain, Docs guard, E2E critical flows i CI gate.
- Perf [`52246538167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538167) — **success**.
- PR E2E critical-flows check je green, ali korak `Wait for the merged revision to be deployed` je bio `skipped` u pull requestu. To **nije** deploy-gated spec-64 acceptance.
- Uslovni poslovi `Disable email channel`, AppSetting repair, read-only/settings inventory i E2E install wizard bili su `skipped`; nisu računati kao passed testovi.
- Raniji CI [`52245203174`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52245203174) pao je zbog zastarjelog metric-cardinality očekivanja (514 naspram 516 normalizovanih routeova) i Prettier formata u dva frontend fajla. `d9639d1` je uskladio budžet/test i format; ciljani metric testovi **3/3**, `metrics:cardinality:check` i frontend `format:check` su zatim prošli lokalno.
- Prije ovog dokumentacijskog follow-upa, backend build/lint/Jest; frontend build/Vitest/i18n (496 fajlova / 2.036 testova); integration harness; selector/scope testovi i wiring manifest (**99 controllera / 645 ruta**) bili su passed na kodnom headu.
- Nakon ovog docs updatea, lokalni `node scripts/check-docs-content.mjs` i docs guard tests (**9/9**) prošli su; backend findings traceability (`700/700`, **498 zatvoreno / 202 otvorena**) i checker tests (**24/24**) prošli su; dodani Markdown link targeti postoje i `git diff --check` je čist. Ovo su lokalne docs provjere, ne zamjena za final-head GitHub CI/Perf.

Pošto je closeout dodan u isti PR, merge gate je rezultat za **njegov finalni head**, uključujući ove dokumente — ne samo citirani prethodni kodni head. Ne mergeati dok GitHub ne pokaže zelene final-head CI i Perf checkove.

## Spec 64 — komanda i siguran target

Podržana Playwright komanda, iz direktorija `e2e/`, nakon `npm ci`, instalacije Chromiuma i lokalnog popunjavanja `e2e/.env` prema `e2e/.env.example`:

```sh
npm run test -- tests/64-support-bundle-recent-request-log.spec.ts --retries=0
```

`e2e/.env` mora usmjeravati `E2E_API_URL` i `E2E_BASE_URL` na isti deployed test stack i sadržavati tačan `E2E_TARGET_ID` i 12-hex `E2E_TARGET_DATABASE_FINGERPRINT` koji odgovaraju `/health/e2e-target`; postavi i disposable SuperAdmin test aktera. Za MFA reset/ponovno enrolovanje global setupu treba ili siguran, isti testni `DATABASE_URL` ili unaprijed poznat `E2E_SUPERADMIN_TOTP_SECRET`/`.auth/mfa.json`. Ne šalji vrijednosti secreta u chat.

**Ne pokretati ovu komandu protiv stvarne produkcije.** Testni backend mora eksplicitno attestovati `disposable: true` i `environment: development`, `staging` ili `test`, uz podudaranje target ID-a i DB fingerprinta. Produkcijski/neoznačeni target vraća odbijanje prije testnih mutacija. Global setup može mijenjati instalacijske/testne račune i stanje najava/timera; spec kreira dva privremena SuperAdmina, šalje request/approval/download i briše testne aktere u cleanupu. Korisnik treba prijaviti rezultat pokrenutog speca; prije toga `BA-obs-03` i `BA-obs-04` ostaju neprihvaćeni.

## Registar, rollout i sljedeći korak

- Zatvoreni ovim paketom: **nijedan**. `BA-obs-04` ostaje otvoren do prijavljenog spec-64 acceptance rezultata; `BA-obs-03` ostaje zasebno otvoren.
- Kontrolni zbir ostaje **202 otvorena / 498 zatvorenih / 700 ukupno**; Val 9 **54 otvorena / 17 zatvorenih / 71 ukupno**. Generisani plan i traceability brojevi se ne mijenjaju.
- Nema DB migracije ni produkcijske konfiguracijske promjene. Ne mijenjati CI threshold niti E2E target attestation da bi se test pustio na produkciju.
- Sljedeći planirani nalaz nakon što oba W9.17/W9.18 acceptance gatea budu riješena: **W9.19 — `BA-obs-05` (P2)**, dedicated config-snapshot allowlist i invariant za isključenje tajni.
