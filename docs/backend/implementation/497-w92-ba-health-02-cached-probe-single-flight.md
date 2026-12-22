# W9.2 — BA-health-02: single-flight `CachedProbe` preko isteka TTL-a

**Paket:** W9.2 — `BA-health-02` (P2)<br>
**Status:** implementacija je na grani; nalaz ostaje otvoren do zelenog PR CI-ja<br>
**Kodni commit / testani SHA:** čeka prvi package commit i CI<br>
**CI:** još nije pokrenut<br>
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

## Lokalni gateovi i ograničenja

- `npm run build` (`nest build`) — prošao.
- `npx eslint src/modules/health/health-probes.ts src/modules/health/health-probes.spec.ts --max-warnings=0` — prošao, 0 upozorenja.
- `npm run wiring:check` — prošao: **99 controllera / 642 ruta**.
- Praćenje nalaza: **700/700**; P1/P2/P3 **175/372/153**, **483 zatvoreno / 217 otvoreno**, registar i generisani plan usklađeni. `BA-health-02` namjerno ostaje otvoren; njegov status se ne zatvara prije zelenog PR CI-ja.
- Provjera dokumentacije: **32 stranice / 8 prevoda / 10 provjera**; testovi dokumentacije i određivanja CI opsega **18/18**, testovi provjere registra nalaza **24/24**; relativne veze i `git diff --check` čisti.
- PR CI još nije pokrenut. Nema izmjene API-ja ni korisničkog sučelja, pa posebno E2E pokretanje nije uslov prihvatanja ovog nalaza.

## Sljedeći paket

Nakon zelenog W9.2 PR CI-ja sljedeći po obaveznom redoslijedu je **W9.3 — `BA-health-03` (P2)**: odbiti buduću vremensku oznaku heartbeat-a kao zdrav signal. Nije započet.
