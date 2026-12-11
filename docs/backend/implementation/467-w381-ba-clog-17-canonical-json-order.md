# W3.81 — `BA-clog-17`: canonical redoslijed je odluka, ne ICU

**Datum:** 2026-11-26
**Nalaz:** [`BA-clog-17`](../audits/43-change-log.md#13-determinizam-i-runtime-json) (Unicode `localeCompare` nije eksplicitni canonical byte/codepoint comparator, P3)
**Veze:** [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (lanac i hash), [`W3.75`](443-w375-ba-clog-11-versioned-diff-parser.md) (verzija u payloadu), [`W3.78`](446-w378-ba-clog-14-change-log-correlation.md) (v3 envelope), [`W3.80`](466-w380-ba-clog-16-change-log-diff-budget.md) (budžet prije kanonikalizacije)
**Migracija:** **nema** — `hashVersion` je postojeća kolona bez `CHECK` ograničenja; v4 je nova vrijednost u njoj.

## 1. Defekt

Kanonikalizacija je sortirala ključeve sa `String.prototype.localeCompare`, a diff je sortirao `changes` isto tako.
To nije poređenje znakova nego **kolacija**: zavisi od default locale-a, od ICU verzije ugrađene u Node binary i od
toga je li build `small-icu` ili `full-icu`. Za ekran koji sortira listu to je ispravan alat; za hash nije, jer:

- kolacija nije uređenje po kodnim tačkama — ignoriše veličinu slova i interpunkciju na primarnom nivou
  (`'Z'.localeCompare('a') > 0`, a kodna tačka `Z` (90) je **manja** od `a` (97));
- može vratiti `0` za dva **različita** stringa (kanonski oblik mora biti totalni red; `0` znači „isti string“);
- Node sa `--with-intl=none` daje drugačiju implementaciju, pa „radi kod mene“ nije dokaz o produkciji.

Posljedica nije teorijska: diff digest (`computeChangeLogDiffDigest`) ulazi u hash reda, a hash je ono što verifikator
**ponovo izračuna**. Dvije instalacije sa različitim ICU podacima mogle su se razići o tome je li isti red netaknut —
u obje strane s punim uvjerenjem.

## 2. Rješenje

### 2.1 Eksplicitni comparator

`canonical-json-order.ts` (nov) definiše `compareCanonicalJsonStrings` — poređenje po **kodnoj tački**, što je isto što i
**UTF-8 byte order** (UTF-8 je tako dizajniran). Nema locale-a, nema ICU-a, nema normalizacije, nema konfiguracije.
`sortCanonicalJsonStrings` je kopija sortirana tim redom.

Namjerno **nije** RFC 8785 (JCS), koji sortira po UTF-16 code unit-ima: taj red nije byte order — astralni znak
(U+10000…, u UTF-16 surrogate par `D800…`) je po UTF-16 **ispred** U+E000…U+FFFF, a po kodnoj tački **iza** njega.
Pošto je artefakt SHA-256 nad UTF-8 bajtovima, red bajtova je osobina koja nosi dokaz; test to pinuje (astralni znak
protiv U+FFFD) da se ne „popravi“ nazad.

### 2.2 Dva kanonska oblika, oba imenovana

`canonicalize-json.ts` sada ima dvije funkcije i nijedna nije slučajna:

| funkcija | red | ko je koristi |
|---|---|---|
| `canonicalizeJson` | kolacija (`localeCompare`) — **zamrznuto** | verifikacija redova v1–v3, i moduli čiji je digest njihov vlastiti ugovor (audit log, idempotency, outbox) |
| `canonicalizeJsonStable` | kodna tačka — **novo** | svaki novi change-log zapis (v4) |

Stari oblik nije „popravljen“ nego **zamrznut**: redovi napisani prije v4 su svojim diff digestom commitovali na taj red,
i verifikacija po novom pravilu bi **intaktnu istoriju** proglasila krivotvorenom. Zato `canonicalizeJson` ostaje, sa
komentarom koji kaže zašto postoji.

### 2.3 Hash verzija 4

`changeLogHashVersions.v4` je **isti envelope kao v3** — mijenja se samo pravilo po kojem se uzima diff digest:

- `computeChangeLogDiffDigest(diff, version)` — verzija je sada **obavezan** argument, ne default. Digest i pravilo
  kanonikalizacije su jedna odluka, pa se ne mogu razići;
- v1–v3: `canonicalizeJson` (kolacija) — istorija nastavlja da verifikuje;
- v4+: `canonicalizeJsonStable` (kodna tačka);
- `computeChangeLogHash` default je **v4**; `appendChangeLogChainEntry` piše `hashVersion: 4` i digest po v4;
- `verify-change-log-chain` bira pravilo **po verziji reda** (`hashedVersionOf`), pa jedan lanac smije miješati v3 i v4
  redove — test to pokriva. Nepoznata verzija i dalje nije „intaktno“, nego `HASH_MISMATCH`.

### 2.4 Redoslijed diffa i tie-breakovi

`buildDeterministicDiff` kanonikalizuje sa `canonicalizeJsonStable`, a `unionKeys` i sortiranje `changes` idu po
kodnoj tački — pa je redoslijed `changes` isti na svakom runtime-u. Isto važi za tie-breakove u verifikatoru
(`chainPartition`, `id` pri jednakom `createdAt`) i za sortiranje particija u CLI ispisu: `localeCompare` je zamijenjen
eksplicitnim comparatorom na svim mjestima gdje odgovor ulazi u dokaz ili u njegov prikaz.

### 2.5 Šta ostaje izvan paketa

`canonicalizeJson` (kolacija) i dalje koriste `audit-log` hash, `idempotency` i `outbox`. Njihov digest je njihov vlastiti
ugovor i traži svoj version bump po istom obrascu — to je novi nalaz, ne dio `BA-clog-17`. Ovaj paket ne mijenja njihove
vrijednosti: testovi `audit-log`, `common/idempotency` i `common/outbox` prolaze nepromijenjeni.

## 3. Dokaz

**`change-log/canonical-json-order.spec.ts` — 10 testova (nov):**

- kodna tačka ≠ UTF-16 code unit (astralni znak vs U+FFFD — oba smjera);
- matrica od 24 stringa (ASCII, velika/mala slova, interpunkcija, `é`/`e`+dijakritik, `ß`, ćirilica, emoji, astralni):
  comparator se **poklapa sa `Buffer.compare` nad UTF-8 bajtovima** za svaki par;
- totalni red: `0` samo za isti string (`'a'` vs `'A'`, `'ab'` vs `'a-b'`, `'é'` vs `'e\u0301'`);
- antisimetrija i tranzitivnost; `sortCanonicalJsonStrings` ne mutira ulaz;
- `canonicalizeJsonStable` sortira po kodnoj tački na svakom nivou, čuva red nizova, daje iste bajte za isti podatak u
  drugom redu ključeva i razlikuje se od zamrznutog oblika **tačno tamo gdje kolacija odstupa**;
- **`String.prototype.localeCompare` je monkey-patch-ovan da baca** — kanonski string, redoslijed diffa i v4 digest se
  i dalje izračunaju (dokaz da kanonski put ne konsultuje ICU).

**`compute-change-log-hash.spec.ts` — 23 testa (+1):** pinovane su **obje** digest vrijednosti za `{ Z: 1, a: 2 }` —
v3 `904baf6c…882d`, v4 `b19fcf14…8e9`; v3 vrijednost je ugovor sa istorijom, v4 sa budućnošću.

**`verify-change-log-chain.spec.ts` — 19 testova (+3):** v4 red se verifikuje; v3 red se **ne** verifikuje kao v4
(digest uzet po pogrešnom pravilu je `HASH_MISMATCH`); lanac koji miješa v3 i v4 red verifikuje.

**`append-change-log-chain-entry.spec.ts`, `record-change-log.chain.spec.ts`, `change-log-integrity.spec.ts`:** očekivanja
pomjerena na `hashVersion: 4` / digest po v4; CLI testovi i dalje grade **v3** redove i time dokazuju da stari zapisi
verifikuju po starom pravilu.

**Širi suite:** `change-log` **37 suita / 349 prošlo** (23 preskočeno); `change-log` + `cli` + `audit-log` +
`idempotency` + `outbox` **68 suita / 516 prošlo**; `change-log` + `settings` + `config-versioning` + `tickets` +
`routing` + `sla` + `knowledge-base` + `templates` + `install` + `audit-log` + `privacy` —
**469 suita / 2838 prošlo** (191 preskočeno, 0 padova).

**Puni backend suite:** tri prolaza po putanji (`src/(common|cli|config|app|generated)`, `src/modules/[a-m]`,
`src/modules/[n-z]`), `--maxWorkers=1`, heap 2048 MB — **62 / 440 / 663 suita prošlo** (388 / 2896 / 4231 testova),
**0 padova**. Jedan prolaz nad cijelim skupom u ovom sandboxu (3,9 GB RAM-a) pada na heap limit prije kraja; podjela
po putanji je isti skup, samo manje memorije po procesu.

## 4. Deploy i ponašanje

- **Bez migracije:** `hashVersion` je `Int` bez `CHECK` ograničenja; v4 je vrijednost u postojećoj koloni.
- **Kompatibilnost unazad:** svaki postojeći red (v1–v3) verifikuje istim digestom kao i prije — pravilo se bira po
  verziji reda, a zamrznuti `canonicalizeJson` je netaknut. Nijedan red ne postaje „krivotvoren“ ovim paketom.
- **Kompatibilnost unaprijed:** v4 red **ne može** verifikovati stariji build (nepoznata verzija ⇒ `HASH_MISMATCH`).
  To je namjerno: „ne znam ovo provjeriti“ ne smije se prijaviti kao „intaktno“. Rollback na build prije v4 zato
  zahtijeva svijest da novi redovi izgledaju neprovjerljivi tom buildu.
- **Vidljiva promjena:** kanonski red ključeva u `before`/`after` i red `changes` sada su po kodnoj tački. Za ASCII ključeve
  bez razlika u veličini slova i interpunkciji to je isti red; tamo gdje se razlikuje, razlikuje se i digest — zato v4.
- **Cijena:** isti jedan prolaz kanonikalizacije, bez ICU poziva. Nijedan novi upit.

## 5. Verifikacija

```
npx jest src/modules/change-log/canonical-json-order.spec.ts --maxWorkers=1       # 10/10
npx jest src/modules/change-log/compute-change-log-hash.spec.ts --maxWorkers=1    # 23/23
npx jest src/modules/change-log/verify-change-log-chain.spec.ts --maxWorkers=1    # 19/19
npx jest src/modules/change-log --maxWorkers=1                                    # 349 prošlo (37 suita)
npx jest src/modules/change-log src/cli src/modules/audit-log \
  src/common/idempotency src/common/outbox --maxWorkers=1                         # 516 prošlo (68 suita)
npx eslint src/modules/change-log src/cli src/modules/config-versioning
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run db:migration-policy:check
node scripts/check-backend-findings.mjs && node scripts/check-docs-content.mjs
cd frontend && npx tsc -b && npx prettier --check . && npx eslint . && npm run i18n:check && npx vitest run
```

Rezultati ovog paketa: `tsc -b` čist (samo pre-existing `TS2835` šum u spec fajlovima), `eslint` nad izmijenjenim
fajlovima **0 grešaka / 0 upozorenja**, `nest build` prolazi, `db:validate` i `db:migration-policy:check` (**152**
migracije, bez nove), `wiring:check` (**99** controllera / **641** ruta), `audit:traceability` **698/698**
(454 zatvoreno / 244 otvoreno), `check-docs-content` OK; frontend gate (kod nepromijenjen)
**493 fajla / 2018 prošlo**.
