# W9.17 — `BA-obs-03` (P1): redakcija podataka na granici izvoza

**Datum:** 2026-10-29<br>
**Stanje:** **u toku** — PR #255 je otvoren; final-head CI sa PostgreSQL + Redis integration i Perf su prošli, ali spec 64 nije još izvršen na deployed revisionu, pa `BA-obs-03` nije prihvaćen.<br>
**Opseg:** samo `BA-obs-03` — centralna export-time redakcija nedavnih request logova i audit JSON/CSV/snapshot izvoza. Ne mijenja pohranjene logove, audit redove, hash chain ni konfiguracijski snapshot. `BA-obs-04`–`BA-obs-18` i Audit 40 §18 ostaju otvoreni.

## Faza 0

Prije implementacije pregledani su bazni CI/integration rezultati. Scheduled CI [`51912217546`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51912217546) na baznom SHA `ab023ff3767891fe114d29615aefafad926a1267` imao je neobjašnjen pad PostgreSQL + Redis integration joba `160541038554` i CI gatea; Backend build/test, frontend, container/supply-chain, E2E critical flows i Docs guard su prošli. Root cause tog integration pokušaja nije utvrđen i ovdje se ne pripisuje ni kodu ni okolini bez dokaza.

Integration-only dispatch [`51974867491`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51974867491), pa ponovljeni bazni dispatch [`51983847174`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51983847174), završili su uspješno na SHA `b369adac6c6227707c70f598fb6a250896d5e6fd`. U ponovljenom runu PostgreSQL + Redis job `160726401641` i CI gate `160739404723` su `success`. To su baseline dokazi, ne W9.17 acceptance. Faza 0 je dozvolila početak uz eksplicitno očuvanu, neklasifikovanu istorijsku anomaliju; final-head CI i PostgreSQL + Redis integration su kasnije prošli na PR #255 (vidi E2E i acceptance ispod).

## Implementacija

### Zajednički redakcijski helper

`backend/src/common/logging/sensitive-export-redaction.ts` uvodi zajedničku, ne-mutirajuću transformaciju vrijednosti neposredno prije serijalizacije:

- normalizuje nazive polja radi obuhvata camelCase, snake_case, kebab-case i dotted metadata ključeva;
- rediguje poznata credential polja, direktne identifikatore i česte PII kategorije, uključujući email, telefon, IP, SSN i Luhn-validne payment brojeve;
- obrađuje JSON sadržaj i uobičajene `key=value` / `key: value` fragmente u slobodnom tekstu, uz postojeći `redactLogText`;
- čuva nepovezane dijagnostičke vrijednosti gdje su prepoznatljive; zamjenska oznaka je `[redacted]`;
- ne mijenja izvorni objekat.

### Support-bundle recent logovi

`serialize-support-bundle-recent-log.ts` se poziva iz `SupportBundleService` za svaki log entry prije formiranja JSONL linije. Export `context` i `message` prolaze redakcijski prolaz; svaki neprazan `requestId` postaje `[redacted]`, dok ulazni `null` ostaje `null`. Timestamp, level i JSONL oblik ostaju sačuvani. Sirovi entry u shared storeu/DB-u se ne mijenja.

### Audit export

`serialize-audit-log-export.ts` rediguje kompletan export row prije JSON ili CSV kodiranja: metadata vrijednosti te `entityId`, `actorUserId`, `organizationalUnitId` i `requestId`. Isti serializer pokriva row i whole-export API-je, paginirani stream i support-bundle audit snapshot. Opaque audit `id`, `createdAt`, `action`, `entityType`, `previousHash` i `hash` ostaju radi identiteta/strukture izvoza. Pohranjeni redovi i izračunati hash chain nisu prepravljeni.

Redigovan audit export je prikaz privatnosti, ne dokaz da se hash može ponovo izračunati iz sanitizovanog sadržaja: metadata/identifikatori u exportu mogu se razlikovati od vrijednosti koje su učestvovale u pohranjenom hash envelopeu. Ovaj paket ne uvodi zaseban chain verification report.

Nema migracije, promjene DTO/API formata, izmjene admission limita iz W9.16 ni promjene `config-snapshot.json` pravila.

## Regresijski i red-green dokaz

- Helper testovi koriste canary email, telefon, IP, password/bearer, payment identifier i ugniježđeni body/payload; potvrđuju i da izvorni objekat ostaje nepromijenjen.
- Recent-log serializer testovi potvrđuju redakciju `context`, JSON i slobodnog `message`, `requestId`, očuvanje `null` kroz nullable ugovor i zadržavanje bezopasnih statusnih/token vrijednosti.
- Audit JSON/CSV row i whole-export testovi potvrđuju odsustvo canary vrijednosti iz metadata i top-level actor/entity/OU/request identifikatora, uz očuvane audit `id`/hash polja.
- Snapshot-stream test potvrđuje da redigovani serializer važi i za bounded, paginirani audit excerpt.
- Red-green provjera je privremeno koristila serializer sa `origin/master`: audit-export regresijski test je očekivano pao na izloženom `audit-user@example.test` (**1 failed / 1 passed**). Shell `trap` je vratio W9.17 serializer nakon baseline probe; to nije pad trenutne implementacije.

Lokalni ciljani Jest skup za helper, recent-log serializer, audit JSON/CSV, snapshot stream, support-bundle service i archive testove je **6 suiteova / 23 testa passed**. Širi skup cijelog observability, audit-log i common/logging modula je **35 suiteova / 166 testova passed**; **4 integration suitea / 7 testova su skipped** jer `PRIVACY_IT_DATABASE_URL` i `REDIS_HOST` nisu postavljeni, pa to nije real PostgreSQL/Redis acceptance. Puni backend `npm run lint`, `npm run build` (`nest build`), `wiring:check` (**99 controllera / 642 ruta**) i wiring tests (**18/18**) su prošli. `audit:traceability` potvrđuje **700/700** nalaza, **P1 175 / P2 372 / P3 153**, **498 zatvoreno / 202 otvorena**; checker tests **24/24**. Docs guard je prošao (**32 stranice / 8 prijevoda / 10 provjera**), docs tests **9/9**. E2E TypeScript check, offline E2E helper suite (**59/59**) i `git diff --check` su prošli. E2E npm dependencies su instalirane iz lockfilea; `npm ci` je prijavio jedan high-severity dev-dependency advisory, ali lockfile/dependencies nisu mijenjani.

## E2E i acceptance koji ostaju

Spec [`e2e/tests/64-support-bundle-recent-request-log.spec.ts`](../../../e2e/tests/64-support-bundle-recent-request-log.spec.ts) sada koristi jedinstveni `w917-request-id-canary-*`, traži `[redacted]` u `recent-logs.jsonl` i potvrđuje da arhiva ne sadrži izvorni request ID. Ciljani lokalni Playwright pokušaj (`E2E_STACK_WAIT_MS=1000 npx playwright test tests/64-support-bundle-recent-request-log.spec.ts --retries=0`) stao je u global setupu sa `STACK_UNAVAILABLE` na `http://localhost:10001/health`; test body i target attestation nisu pokrenuti. **Ovo nije passed E2E niti kodni test failure** — lokalni sandbox nema E2E `.env`, `E2E_*` varijable ni pokrenut/attestovan disposable stack. Global setup ovog suitea može mijenjati testno okruženje; zato se spec neće pokretati bez pozitivne target attestation.

PR #255 je otvoren na final-head SHA `ed4d79b04a052ecc9d260390770f733e1d0cadb7`. CI [`51993173887`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51993173887) je `success`: Backend build/test `160756140853`, PostgreSQL + Redis integration `160756140907`, frontend `160756140830`, container/supply-chain `160756140850`, Docs guard `160756140897`, E2E critical flows `160758532909` i CI gate `160765101168` prošli su. E2E install wizard i read-only/secret inventory poslovi su `skipped`, ne passed. Perf [`51993173942`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51993173942) je `success` (k6 job `160755904763`). PR E2E critical-flows job je prošao svoj smoke set, ali nije izvršio spec 64: workflow ga namjerno odgađa jer dijeljeni E2E deployment još ne služi PR revision.

Preostaje merge i post-merge master gate koji čeka da `/health` potvrdi merged SHA, pa pokreće mapirani spec 64 nad deployed revisionom. Spec 64 **nije passed**; do tog deploy-gated acceptancea `BA-obs-03` ostaje `otvoreno`, a package status `u toku`.

## Ograničenja i preostala površina

Redakcija je heuristička, nije schema allowlist i ne može pouzdano prepoznati svaku custom vrijednost/slobodan poslovni tekst. Može i pretjerano redigovati tekstualne dijelove osjetljivog polja. Nema veličina/dubina limita za izvorni log objekat, redaction-statistics manifest ili `config-snapshot.json` filtering; to ostaje izvan `BA-obs-03` i treba ga procjenjivati pod `BA-obs-05`, `BA-obs-15` i drugim audit nalazima. Ne tvrdi se da je bundle u cjelini bez PII/tajni, da je audit chain verified, niti da je promijenjen produkcijski deployment.

**Sljedeći paket:** W9.18 (`BA-obs-04`) — uvoditi step-up, svrhu/razlog, odobrenje, opseg i vremensko ograničenje privilegovanog globalnog izvoza nakon zatvaranja W9.17 acceptance gateova.
