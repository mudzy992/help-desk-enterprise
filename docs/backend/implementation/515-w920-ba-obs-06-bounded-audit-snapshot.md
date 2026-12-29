# W9.20 — `BA-obs-06` (P2): filtrirani, ograničeni audit snapshot

**Stanje:** W9.20 je aktivan na grani `arena/a3b25910-help-desk-enterprise`; closeout nije proglašen. W9.19 (`BA-obs-05`) je prihvaćen nakon zelenog dnevnog CI-ja: dispatch [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069) prošao je odabrane specove **56, 57, 58, 59, 60, 63 i 64 — 12/12**, uključujući spec 64. Korisnik je prihvatio dnevni CI kao zelen. Raniji push [`52467916749`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52467916749) bio je **28/28 ukupno**, bez potvrđenog per-spec izvještaja; scheduled run [`52476364585`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52476364585) završio se watchdog/health-probe prekidom i nije dokaz testa. Nije pokrenut dodatni E2E rerun, u skladu s korisničkim odobrenjem da se nastavi bez njega.

## Nalaz i acceptance granica

`BA-obs-06` je tražio da audit dio support bundle-a ne izvozi cijeli audit lanac bez granica. W9.20 dodaje kanonski date-only filter i OU izbor, selekciju descendenata uz postojeću vidljivost globalnih zapisa, stvarne DB preflight/page granice, tvrde byte-count limite, per-record integrity provjeru i pošten sažetak koji **ne tvrdi kontinuitet filtriranog lanca**. Opseg ne mijenja zapisane audit redove/hash-eve, ne stvara migraciju i ne zatvara W9.20 prije završnih acceptance gateova.

## Implementacija

- Izbor audita je `{ fromDate, throughDate, organizationalUnitId }`, sa ISO UTC date-only vrijednostima, uključivim krajnjim danima, najviše **31 kalendarskim danom**, bez budućih dana; `null` OU znači sve OU-e i globalne zapise. OU izbor se širi na descendentne putanje, a `organizationalUnitId IS NULL` ostaje eksplicitno uključen kao u postojećem SuperAdmin audit prikazu.
- Datumi se pretvaraju u `[from midnight UTC, day-after-through midnight UTC)`. Izbor se ponovo provjerava pri approval-u, a Redis transition atomarno poredi immutable date/OU izbor uz isti scope.
- Repository preflight koristi ograničeni DB upit od `maximumRecords + 1`, `octet_length(metadata::text)` i keyset paginaciju `(createdAt,id)`; stranice su najviše **100** zapisa. Granice su **1.000 zapisa**, **4 MiB** ukupnih metadata, **256 KiB** metadata po zapisu i **8 MiB** konačnog JSON audit dijela. Serijalizovane, redigovane metadata bytes se računaju ponovo prije digest-a i tokom streama, pa redakcija koja uveća payload ne može zaobići limit.
- JSON red se rediguje kroz zajednički export redactor prije serijalizacije. Preflight/stream rade u istoj `RepeatableRead` transakciji, računaju SHA-256 tačnih JSON bytes i fail-closed prekidaju ako se redovi ili stream promijene.
- Integrity summary razlikuje `disabled`, `partial` (sealed/redacted legacy zapisi) i `verified`; izlaže checked/sealed brojeve i navodi `selected-record-hashes` uz `chainContinuity: not-verified-for-filtered-snapshot`. Archive builder provjerava byte count i SHA-256 prema manifestu i odbija mismatch.
- Audit verifier sada odbija nepoznatu hash verziju kao mismatch umjesto da je tretira kao v1 ili sealed v1. UI i API šalju isti immutable izbor pri request-u i approval-u; UI koristi zadnjih sedam UTC dana kao početnu vrijednost i prikazuje izabrani prozor/OU uz zahtjev.

## Dokazi do sada

- Backend fokusirani Jest: **18 suite passed, 1 integration suite skipped; 96 testova passed, 2 skipped**. Pokriveni su verifieri v1–v6/incremental, metadata redakcija i byte sizing, preflight filteri i limiti, snapshot paging/streaming, date/OU validacija, export approval binding, archive digest mismatch i synthetic veliki katalog. Skipped integration suite nije dokaz live Redis/PostgreSQL ponašanja.
- Frontend: API i admin-card specovi **2 fajla / 5 testova passed**.
- `backend npm run build` passed; `frontend npm run build` (`tsc -b && vite build`) passed. Ciljani ESLint za izmijenjene backend i frontend fajlove passed.
- Puni backend `tsc --noEmit -p tsconfig.json` nije čist: i dalje prijavljuje tri TS2835 import-extension dijagnostike u `src/modules/announcements/announcement-delivery.spec.ts:310`, `src/modules/settings/settings-cluster.spec.ts:103` i `src/modules/users/user-delete-audit.spec.ts:111`. Nijedna dijagnostika nije iz W9.20 fajlova; ovaj rezultat nije predstavljen kao uspješan puni typecheck.
- E2E nije ponovljen. To je izričito odobreno; lokalni run ne tvrdi disposable-target ili produkcijsku acceptance attestation.

## Preostalo prije closeouta

1. Zadržati W9.20 otvoren dok paketni CI/integration i dokumentacijski gateovi ne budu pregledani.
2. Ne tvrditi live Redis Lua ili PostgreSQL behavior na osnovu unit testova; integration spec je bio skipped u ovom sandboxu.
3. E2E se ne pokreće ponovo bez nove korisničke upute; koristiti već odobrene dnevne CI rezultate gdje su primjenjivi.
4. Provjeriti da traceability/docs guard-i ostanu konzistentni nakon završnog diff review-a.

**Nema izmjene audit persistence formata ni Prisma migracije u opsegu W9.20.**
