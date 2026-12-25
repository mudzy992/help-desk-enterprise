# W9.2 — BA-health-02: single-flight `CachedProbe` preko isteka TTL-a

**Paket:** W9.2 — `BA-health-02` (P2)<br>
**Status:** `BA-health-02` zatvoreno (W9.2); PR #235 je kasnije mergean u `master` kao [`693e6dac`](https://github.com/mudzy992/help-desk-enterprise/commit/693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d); deployment nije potvrđen<br>
**Kodni commit / testani SHA:** `ccbfeb3bfcb8ab3c937657b379ffc76c234cbe66`<br>
**PR CI:** [#235](https://github.com/mudzy992/help-desk-enterprise/pull/235) · [run `51087093920` — success](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087093920)<br>
**Perf smoke:** [run `51087094091` — success](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087094091)<br>
**DB migracije:** nema

## Faza 0 — početno stanje i trijaža prije koda

Preduslovna provjera je završena prije implementacije. Detaljni runovi, klasifikacija i ograničenja logova su u [historiji §2.6](../EXECUTION-PLAN-HISTORY.md#26-faza-0--baseline-prije-w92-nakon-w91). Sažetak: trenutno osnovno stanje koda nakon W9.1 je zeleno; PR CI run `51065043865` uključio je uspješan stvarni PostgreSQL + Redis integracijski posao i E2E critical flows, a post-merge master CI `51071904197` je zelen za build/test, container, frontend, Docs guard i E2E (integracija je tada preskočena zbog opsega izmjena). Stari planirani CI run `50998340075` imao je dependency-audit i E2E padove; dependency-audit je razriješen i potvrđen zelenim runom `51017044206`. Tačan E2E spec iz starog runa nije moguće potvrditi: GitHub Actions log i Playwright artefakt vratili su EOF, a kasniji relevantni E2E runovi su prošli. Taj stari pad nije dokazano ponovljiv niti mu je poznat tačan uzrok.

## Nalaz i kriterij prihvatanja

`CachedProbe` je čuvao Promise i vrijeme početka probea u jednom TTL zapisu. Ako probe traje duže od TTL-a, sljedeći monitor je započinjao novi DB/Redis rad dok je prethodni još trajao. W9.1 je ograničio i otkazivao osnovni readiness rad, ali nije spriječio preklapanje unutar pomoćnog mehanizma predmemorije.

Prihvatanje za W9.2: deterministički test drži probu na čekanju preko TTL-a i potvrđuje da svi pozivi dijele isti Promise, da nema drugog istovremenog rada te da nova proba počinje nakon što se prethodna završi ili bude otkazana.

## Implementacija

- `CachedProbe` sada vodi zaseban `inFlight` Promise. Dok on postoji, svaki `get()` ga vraća bez obzira na starost TTL predmemorije.
- Po uspjehu ili grešci (`resolve`/`reject`), `inFlight` se čisti samo ako slot još pokazuje na isti Promise. Nakon isteka TTL-a, poziv nakon završetka započinje novu probu; vremenska oznaka predmemorije ostaje vezana za početak probea.
- Ne mijenjaju se HTTP/API ugovor, postojeća TTL vrijednost, shema, Redis/DB integracija ni politika da se odbijeni završeni Promise čuva do isteka prvobitnog TTL-a. Vraćanje sistemskog sata unazad i vremenski pomak među replikama nisu dio ovog paketa.

## Direktni red/green testni dokaz

- Prije izmjene: postojeći `health-probes.spec.ts` prošao je **14/14**.
- Dodana su dva deterministička regresijska slučaja: proba koja ostaje na čekanju preko TTL-a te novi pokušaj nakon otkazivanja/odbijanja. Na starom kodu su oba pala (**2 failed / 14 passed**); nakon izmjene prolaze.
- Nakon izmjene: `health-probes.spec.ts` **16/16 prošao**.
- Cijeli health modul: **5 skupova / 36 testova prošlo**; **2 integracijska skupa / 6 testova preskočeno** jer sandbox nema DB/Redis okruženje. To su testovi stvarnih integracija i nisu prijavljeni kao prošli.

## Lokalni gateovi

- `npm run build` (`nest build`) — prošao.
- `npx eslint src/modules/health/health-probes.ts src/modules/health/health-probes.spec.ts --max-warnings=0` — prošao, 0 upozorenja.
- `npm run wiring:check` — prošao: **99 controllera / 642 ruta**.
- Praćenje nalaza nakon closeouta: **700/700**; severity P1/P2/P3 **175/372/153**; **484 zatvorena / 216 otvorenih** (otvoreno: 53 P1 / 114 P2 / 49 P3); registar i generisani plan usklađeni.
- Provjera dokumentacije: **32 stranice / 8 prevoda / 10 provjera**; testovi dokumentacije i određivanja CI opsega **18/18**, testovi provjere registra nalaza **24/24**; relativne veze i `git diff --check` čisti.
- Lokalno su 2 integracijska skupa / 6 DB/Redis testova preskočeni zbog nedostupnih servisa; CI ispod je izvršio stvarni PostgreSQL + Redis integration gate.

## PR CI acceptance

PR CI run [`51087093920`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087093920) na kodnom SHA-u `ccbfeb3bfcb8ab3c937657b379ffc76c234cbe66` je **success**:

- Backend build + test `157747493824` — prošao.
- PostgreSQL + Redis integration `157747493820` — prošao (**22m12s**).
- Backend container + supply chain `157747493765`, frontend build + test `157747493972`, Docs guard `157747493700` — prošli.
- E2E critical flows `157754004270` — prošao (**10m02s**); CI gate `157765159527` — prošao.
- E2E install wizard i pomoćni inventory/setup poslovi — `skipped`, ne passed; nisu acceptance uslov za ovaj paket.

Odvojeni Perf smoke run [`51087094091`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087094091) je **success** (`k6 smoke` job `157747066066`, **8m04s**): query budget **2.692 prosjek / 50,726 zahtjeva / p95 8 / maksimum 60**, unutar praga **3.24**.

`BA-health-02` je zatvoren nakon zelenog CI-ja. PR [#235](https://github.com/mudzy992/help-desk-enterprise/pull/235) je kasnije mergean u `master` kao [`693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d`](https://github.com/mudzy992/help-desk-enterprise/commit/693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d); deployment nije potvrđen. Nema izmjene API ugovora ni korisničkog sučelja, pa zaseban E2E dispatch nije bio potreban; mapirani E2E critical flows prošli su u PR CI-ju.

## Sljedeći paket

W9.3 (`BA-health-03`) je bio sljedeći paket u trenutku ovog closeouta i sada je zatvoren; mergean PR #235 obuhvatio je oba nalaza, a cadence-derived refactor je kasnije CI-verificiran u PR #236 runu `51188133934`. Tadašnji naredni paket W9.4 (`BA-health-04`) sada je zatvoren nakon zelenog CI-ja i PG/Redis acceptancea; detalji su u [paketu 499](499-w94-ba-health-04-configured-worker-staleness.md). Nakon W9.4 closeouta naredni je bio W9.5 (`BA-health-05`); W9.5–W9.15 su od tada zatvoreni. Sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1); prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md).
