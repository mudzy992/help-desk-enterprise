# W9.15 — `BA-obs-01` (P1): bounded support-bundle generation

**Datum:** 2026-10-29
**Stanje:** implementacija i lokalni ciljani gate prolaze; paket je **još otvoren** do završnog CI i DB-integracijskog dokaza.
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
- `npm run audit:traceability` — prošao, 700/700 nalaza usklađeno (496 zatvoreno / 204 otvorena).
- Ciljani lokalni Jest: **10 suiteova / 30 testova prošlo**; PostgreSQL acceptance spec je registrovan, ali lokalno preskočen jer `PRIVACY_IT_DATABASE_URL` nije postavljen.
- `npm run test:integration-harness` — prošao, 35/35; guard potvrđuje da svaki real-DB spec, uključujući novi W9.15 spec, ide kroz CI runner.
- `DATABASE_URL`, `PRIVACY_IT_DATABASE_URL`, `REDIS_URL` su unset; Docker/`psql` nisu dostupni u sandboxu. Lokalni real PostgreSQL acceptance nije moguć. Završni W9.15 PR CI/Perf još nije pokrenut.

## Status prihvatanja

`BA-obs-01` ostaje `otvoreno` dok W9.15 PostgreSQL test sa 6.000 stvarnih katalog redova i final-head PR CI/Perf ne prođu na istom SHA-u. Lokalni sintetički test provjerava page-bounded serijalizaciju i kompletnu/hash-konzistentnu ZIP arhivu; nije tvrdnja o production RSS-u, temp-volume kapacitetu ili deployment concurrency limitu. Real-DB spec je dodat u `scripts/run-isolated-integration.mjs`; ne zatvara `BA-obs-02`–`BA-obs-18` niti audit 40 §18.

Sljedeći paket: W9.15 (BA-obs-01) — završiti PostgreSQL acceptance i final-head PR CI/Perf na istom SHA-u prije zatvaranja nalaza.
