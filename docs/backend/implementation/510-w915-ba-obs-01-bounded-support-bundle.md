# W9.15 — `BA-obs-01` (P1): bounded support-bundle generation

**Datum:** 2026-10-29
**Stanje:** W9.15 je prihvaćen; `BA-obs-01` je **zatvoren** nakon final-head PostgreSQL + Redis, CI/Perf i post-merge CI dokaza. Scope ostaje ograničen na ovaj nalaz.
**Opseg:** samo `BA-obs-01`; concurrency/size/rate-limit nalaz `BA-obs-02` i privatnost `BA-obs-03` ostaju zasebni paketi.

## Promjena

Prethodni support-bundle put prikupljao je konfiguraciju, audit i recent logs u memorijske objekte/stringove, a zatim vraćao kompletan ZIP `Buffer`. Novi put:

- serijalizuje konfiguracijske kolekcije u JSON stream kroz stranice do 128 redova; catalog hash se izračunava inkrementalno, a ponovljeno čitanje je u istoj PostgreSQL `RepeatableRead` transakciji;
- čita audit eksport kroz stranice do `auditLogStreamPageSize` (500) redova, uz isti newest-window limit od 5.000 zapisa;
- čita recent logs kroz keyset stranice od 256, uz postojeći limit od 50.000 zapisa i hronološki redoslijed;
- `archiver` komprimuje ulaze u privatni privremeni ZIP fajl (`mkdtemp`, datoteka mode `0600`); servis vraća `Readable`, ne ZIP `Buffer`;
- uklanja privremeni direktorij nakon završetka/preuzimanja, greške ili neuspjelog success-audit upisa; `Request`/`Response` prekid propagira `AbortSignal` do generisanja i prekida djelimični artefakt;
- success audit se upisuje tek nakon izgradnje i završetka konzistentne DB transakcije; ako audit ne uspije, arhiva se briše i zahtjev se odbija.

ZIP struktura, nazivi dijelova, manifest, `application/zip`, `Content-Disposition` i `no-store` ugovor ostaju isti. Sam download je sad stream iz privremenog fajla umjesto in-memory buffer-a. Privremeni spool koristi filesystem; produkcijski deployment mora osigurati odgovarajući disk-backed `tmpdir` i kapacitet. Row/byte/time/concurrency limiti nisu dio ovog paketa i ostaju otvoreni kroz `BA-obs-02`.

## Regresijski i sintetički dokaz

- sintetički katalog od **6.000 usluga** prolazi kroz stvarni service/ZIP put; test provjerava da svaka usluga postoji u izlazu, da je catalog hash jednak kanonskom hash-u svih ulaza, da svaki DB read traži najviše 128 redova i da rezultat nema `buffer` polje;
- audit serializer emituje svih 5.000 dopuštenih najnovijih redova u 500-rednim stranicama bez duplikata/preskakanja;
- recent-log serializer emituje sintetičkih 600 zapisa u stranicama do 256;
- ZIP test provjerava uključene/isključene dijelove, dva istovremena arhiviranja i prekid tokom djelimičnog ZIP-a;
- controller test provjerava prekid klijenta tokom generisanja i da uspješan odgovor koristi stream;
- service test provjerava cleanup i odbijanje odgovora kad success-audit upis ne uspije;
- auth compatibility test pokriva odbijanje lokalnog Admina sa lažnim `x-step-up-token`; reporter lifecycle suiteovi ostaju uključeni;
- log-redaction corpus provjerava da secret/cookie/auth canaries ne dođu do in-memory i persistent recent-log sinkova.

## Reconciliacija i Faza 0 (2026-10-29)

- Remote fast-forward na `87cff53c3601558157d798bea5e7a6ae28a03acf` je završen nakon sigurnog stash-a. Provjera sadržaja: od 110 izmijenjenih tracked putanja u `stash@{0}`, 95 je već identično bilo na remote HEAD-u, 15 je vraćeno identično u worktree; svih 62 putanja iz untracked stabla su vraćene bez razlike. Nema unmerged index unosa; `stash@{0}` je namjerno sačuvan.
- Faza 0 baseline je ponovo pregledan: posljednji raspoloživi dnevni full CI `51746500559` i post-merge master CI nakon W9.14 `51768141535` su zeleni; nije pronađen nerazjašnjen crveni baseline za ovaj paket.
- GitHub REST provjera ne nalazi otvoreni PR za `arena/a3b25910-help-desk-enterprise`; prethodni PR #249 je već merged i ne nosi W9.15 izmjene. W9.15 promjene zato ne nasljeđuju njegove CI/Perf rezultate.

## Lokalni gate (2026-10-29)

- `npm run build` — prošao.
- `npm run lint` (`eslint . --max-warnings=0`) — prošao, 0 upozorenja.
- `npm run wiring:check` — prošao, 99 controllera / 642 ruta.
- Pre-acceptance lokalni traceability snapshot: `npm run audit:traceability` prošao, 700/700 nalaza usklađeno (496 zatvoreno / 204 otvorena u tom checkpointu; aktuelno nakon W9.15 zatvaranja: 497/203).
- Ciljani lokalni Jest: **10 suiteova / 30 testova prošlo**; PostgreSQL acceptance spec je registrovan, ali lokalno preskočen jer `PRIVACY_IT_DATABASE_URL` nije postavljen.
- `npm run test:integration-harness` — prošao, 35/35; guard potvrđuje da svaki real-DB spec, uključujući novi W9.15 spec, ide kroz CI runner.
- `DATABASE_URL`, `PRIVACY_IT_DATABASE_URL`, `REDIS_URL` su unset; Docker/`psql` nisu dostupni u sandboxu. Lokalni real PostgreSQL acceptance nije moguć; taj kriterij je naknadno potvrđen u final-head PR CI-ju na `d27c8c277d9c835573a65cd6acecb04b4b0926b7` (vidi status prihvatanja).

## Status prihvatanja

`BA-obs-01` je **zatvoren kroz W9.15**. Svi završni kodni kriteriji prošli su na istom final-head SHA-u `d27c8c277d9c835573a65cd6acecb04b4b0926b7`:

- PR CI [`51790628598`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628598), attempt 2, **success**; real PostgreSQL + Redis integration job [`160124603679`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628598/job/160124603679) je prošao, uključujući registrovani acceptance spec sa 6.000 stvarnih katalog redova. Backend build/test, frontend, container/supply-chain, Docs guard, mapirani E2E critical flows i CI gate su također prošli.
- Perf smoke [`51790628590`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628590), k6 job `160110915542`, **success**. Svi pragovi su prošli: service-catalog payload p95 ≤1.024 KB; ticket-message p95 <1.000 ms; ticket detail/list i service catalog p95 <500 ms; contract failures <1 i HTTP failure rate <0,01%. Query budget: prosjek 2,692 kroz 50.342 zahtjeva, p95 8, maksimum 67, prag 3,24.
- PR [#250](https://github.com/mudzy992/help-desk-enterprise/pull/250) je mergean kao [`5f47a16b9611c770fd34186e8f8f9262c7be792e`](https://github.com/mudzy992/help-desk-enterprise/commit/5f47a16b9611c770fd34186e8f8f9262c7be792e). Post-merge master CI [`51798622189`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51798622189) na tom merge SHA-u je **success**: backend `160136479200`, frontend `160136479293`, Docs guard `160136479339`, container/supply-chain `160136479410`, E2E critical flows `160139776754` i CI gate `160143884439` prošli. Post-merge PostgreSQL + Redis job `160136481810` je skipped po push change-scopeu; real-DB acceptance je PR job `160124603679`.

Transparentnost: prvi pokušaj PR CI-ja pao je u PostgreSQL + Redis integraciji na `health-controller.integration.spec.ts`; logs/artifacts nisu bili dostupni, pa root cause nije potvrđen. Failed-jobs rerun (attempt 2) prošao je i obuhvatio W9.15 integration acceptance. Ovaj istorijski prvi pad se ne predstavlja kao objašnjen.

Lokalni sintetički test provjerava page-bounded serijalizaciju i kompletnu/hash-konzistentnu ZIP arhivu; nije dokaz production RSS-a, temp-volume kapaciteta ili deployment concurrency/size/time limita. Privremeni spool i dalje zavisi od filesystem-backed `tmpdir`. Ovim se zatvara **samo** `BA-obs-01`; `BA-obs-02`–`BA-obs-18` i audit 40 §18 ostaju izvan ovog paketa i ne zatvaraju se ovim acceptanceom.

Sljedeći paket po planu: **W9.16 (`BA-obs-02`, P1)**; nije dio W9.15 closeouta.
