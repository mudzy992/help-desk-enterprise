# W3.65 — `BA-config-versioning-13`: paket ima identitet, ključ i porijeklo

**Datum:** 2026-12-10
**Nalaz:** [`BA-config-versioning-13`](../audits/30-config-versioning.md#8-package-importexport-integritet) (unsigned potvrđuje isti operator; nema key ID/rotation/source allowlist/anti-replay; `exportedAt`/`sourceVersion` bez granica, P2)
**Veze:** [`W3.31`](424-w327-ba-config-versioning-04-single-active-activation.md) (step-up kao obrazac za privilegovane radnje), [`W3.32`](429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md) (identitet i status unutar transakcije), [`W3.33`](430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md) (ništa se ne primjenjuje tiho)

## 1. Defekt: paket je bio datoteka, ne poruka

`POST /config-versions/import` je znao tri stvari o datoteci: da li je JSON, da li se kontrolni zbir slaže i da li HMAC odgovara. Sve ostalo — **odakle** je došla, **kada** je izvezena, **ko** je potpisao i da li je **ista datoteka već primijenjena ovdje** — nije postojalo.

Posljedice su bile konkretne:

1. **HMAC je dokazivao posjedovanje tajne, ne autora.** Jedan `CONFIG_PACKAGE_SIGNING_KEY` za cijelu instalaciju: potpis je značio „neko iz naše kuće", ne „ovaj paket". Rotacija ključa je istovremeno obesmislila svaki paket koji je bio u letu — stari ključ više nije postojao nigdje da ga provjeri.
2. **Nepotpisan paket je prihvatan jednim klikom istog operatora** (`confirmUnsigned`), bez ijedne dodatne provjere i bez traga u auditu da je iko potvrdio lično.
3. **Nije bilo pojma izvora ni starosti.** Paket iz bilo kojeg okruženja, izvezen bilo kada, ulazio je u produkciju ako se kontrolni zbir slagao. `exportedAt` je bio proizvoljan neprazan string (`"yesterday"` je bio datum), `sourceVersion` bilo koji cijeli broj — uključujući 0 i −4, koji su išli pravo u provenance novog nacrta.
4. **Isti paket je mogao biti uvezen dvaput.** Drugi uvoz je stvarao drugi nacrt istog sadržaja i trošio drugi broj verzije; na ekranu su izgledala kao dvije nezavisne promjene.
5. **Parser je ograničavao bajtove, ne rad.** 5 MB `[[[[…` ili deset hiljada sitnih redova prolazilo je u validaciju, plan rješavanja i audit red — količina posla je bila proporcionalna sadržaju datoteke.

## 2. Rješenje

### 2.1 Prsten ključeva, imenovan u zaglavlju (format 2)

Zaglavlje paketa sada nosi dva polja, **oba unutar kontrolnog zbira**:

```
formatVersion      2
packageId          UUID  — identitet ovog sadržaja (anti-replay)
signatureKeyId     "2026-10" | null — ključ koji je potpisao
```

Ključevi se čitaju u prsten:

| varijabla | značenje |
| --- | --- |
| `CONFIG_PACKAGE_SIGNING_KEYS` | `id:secret,id:secret` — svaki `secret` ≥ 32 znaka, `id` po `^[a-z0-9][a-z0-9._-]{0,31}$` |
| `CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID` | kojim se ključem **potpisuje**; mora postojati u prstenu |
| `CONFIG_PACKAGE_SIGNING_KEY` | stari jednotajni ključ; ulazi u prsten kao `legacy` (rotacija bez prekida) |

`readConfigPackageSigningKeyRing()` vraća `null` kada **nijedan** ključ nije konfigurisan (to je jedini slučaj u kojem je nepotpisan uvoz uopšte moguć). Neispravan unos se odbacuje pojedinačno; ako `…_ACTIVE_KEY_ID` imeni ključ koji nije u prstenu, `activeKeyId` je `null` i **izvoz odbija** da potpiše (503 `CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED`) umjesto da tiho potpiše ključem koji je operator mislio da je penzionisan.

Provjera potpisa ima sada **pet** stanja umjesto četiri:

| stanje | značenje |
| --- | --- |
| `valid` | potpis odgovara, ključ je pouzdan (ime ključa se vraća u `signatureKeyId`) |
| `invalid` | potpis ne odgovara sadržaju — datoteka je mijenjana |
| `unsigned` | nema potpisa |
| `no_key` | potpis postoji, ali **ova** instalacija nema nijedan ključ |
| `unknown_key` | potpis je napravljen ključem koji ova instalacija **ne poznaje** |

`unknown_key` je namjerno odvojen od `invalid`: „dodaj ključ u prsten" i „neko je mijenjao datoteku" su dva različita odgovora i samo prvi se rješava konfiguracijom. Format 1 (paketi bez `packageId`) ostaje čitljiv: potpis bez imena ključa provjerava se **svakim** pouzdanim ključem, pa paket potpisan prije rotacije prolazi dok je stari ključ u prstenu. Downgrade nije moguć: polja su u kontrolnom zbiru, a v1 zaglavlje sa `packageId` se odbija kao format.

### 2.2 Anti-replay: ledger koji se puni prije numeracije (migracija `20271210100000_w365_package_import_ledger`)

```
ConfigPackageImport
  id                 TEXT PK   — packageId, ili "checksum:<sha256>" za format 1
  checksum, sourceEnvironment, sourceVersion
  signature, signatureKeyId
  importedAt, importedByUserId (FK → User, ON DELETE SET NULL)
  configVersionId    TEXT UNIQUE (FK → ConfigVersion, ON DELETE SET NULL)
```

Ključ je identitet paketa. Format 1 nema svoj identitet, pa je kontrolni zbir jedino stabilno ime tih bajtova; ponovni uvoz **istih bajtova** se odbija, a datoteka koja se razlikuje u jednom bajtu nije replay i sudi se sama.

Red se upisuje **prije** nego što se alocira broj verzije, unutar iste transakcije:

```
claim(packageId)  → P2002 ⇒ 409 CONFIG_PACKAGE_REPLAYED (transakcija se vraća u cjelini)
createConfigVersionRow(...)  → numeracija pod istim lockom kao create (W3.32)
update(ledger.configVersionId)
audit config_version.import
```

Posljedica: dva paralelna uvoza istog paketa daju **tačno jednu** verziju, a gubitnik ne troši broj. `configVersionId` je `UNIQUE` i `SET NULL`, pa brisanje nacrta ne briše činjenicu da je paket potrošen — inače bi se replay prozor ponovo otvorio.

Pregled (`/import/preview`) čita isti ledger i vraća `replay.alreadyImported` + `importedAt`; ekran tako pokaže „već uvezen {{date}}" prije nego operator uopšte klikne uvoz.

### 2.3 Politika uvoza: izvor i starost su settings, ne pretpostavke

| ključ | tip | default | značenje |
| --- | --- | --- | --- |
| `private.configVersioning.packageImport.allowedSourceEnvironments` | string (CSV) | `''` | prazno = svaki izvor; inače samo navedena imena (case-insensitive) |
| `private.configVersioning.packageImport.maxAgeDays` | number 0–3650 | `0` | 0 = bez ograničenja starosti |

Paket koji ne navede izvor **ne** prolazi allowlistu: `""` nije „bilo koji od njih", jer se porijeklo ne može provjeriti. Ograničenje starosti se računa iz `exportedAt` (+ `maxAgeDays`) i odbija sa **409 `CONFIG_PACKAGE_EXPIRED`** (`context`: `exportedAt`, `expiresAt`). Neispravna vrijednost postavke se čita kao „bez ograničenja", nikada kao „isteklo sada".

### 2.4 Verdict je jedan, i preview i uvoz ga čitaju

`evaluateConfigPackageImportGate()` vraća **listu** blokera i `requiresStepUp`. Redoslijed je namjeran: `signature_invalid`/`signature_key_unknown`/`signature_required`, pa `source_not_allowed`, `expired`, `replayed`, `unresolved_references`, a `unsigned_not_confirmed` **posljednji** — jer je to jedini bloker koji se rješava klikom, pa nema smisla da zakloni odgovor koji se klikom ne rješava.

| bloker | HTTP | kod |
| --- | --- | --- |
| `signature_invalid` | 400 | `CONFIG_PACKAGE_SIGNATURE_INVALID` |
| `signature_key_unknown` | 400 | `CONFIG_PACKAGE_SIGNATURE_KEY_UNKNOWN` |
| `signature_required` | 400 | `CONFIG_PACKAGE_SIGNATURE_REQUIRED` |
| `unsigned_not_confirmed` | 400 | `CONFIG_PACKAGE_UNSIGNED_NOT_CONFIRMED` |
| `source_not_allowed` | **409** | `CONFIG_PACKAGE_SOURCE_NOT_ALLOWED` |
| `expired` | **409** | `CONFIG_PACKAGE_EXPIRED` |
| `replayed` | **409** | `CONFIG_PACKAGE_REPLAYED` |
| `unresolved_references` | 400 | `CONFIG_PACKAGE_UNRESOLVED_REFERENCES` (+ `details`) |

`canImport` je sada `blockers.length === 0` — ekran ne može obećati uvoz koji server odbija.

### 2.5 Nepotpisan uvoz ostaje moguć — ali eksplicitno i lično

- **Prsten postoji** → paket bez provjerljivog potpisa se odbija (`signature_required`); kvačica ne pomaže.
- **Prsten ne postoji** → `confirmUnsigned` i dalje radi, ali sada traži **syjež dokaz identiteta** za novu namjenu `config-import` (`StepUpPolicyService.assertConfirmed`, kod u `X-Step-Up-Code` zaglavlju ili passkey marker sesije) i upisuje način u audit (`stepUp`).

Time je zadovoljen uslov nalaza: flag ostaje, ali nije više radnja bez aktera. Bez subjekta (worker) → `401 IDENTITY_CONFIRMATION_REQUIRED`, isti ugovor kao izvoz.

### 2.6 Zaglavlje ima oblik, ne „bilo koji string"

- `exportedAt` mora biti tačno format izvoznika (`YYYY-MM-DDTHH:mm:ss.sssZ`) **i** round-trip kroz `Date` — `2026-02-30T00:00:00.000Z` ima ispravan oblik, a `Date.parse` ga tiho pretvara u 2. mart, pa se odbija.
- `sourceVersion` mora biti cijeli broj ≥ 1 (i ≤ `INT4` maksimum).
- `packageId` (format 2) mora biti UUID; `signatureKeyId` mora zadovoljiti gramatiku imena ključa ili biti `null`.
- Format 1 **ne smije** nositi `packageId`/`signatureKeyId` (polja su van njegovog kontrolnog zbira).

### 2.7 Strukturne granice prije parsiranja

`assertConfigPackageStructure()` prolazi kroz već parsirani JSON i odbija dokument koji prelazi: dubinu **24**, **200 000** čvorova, **20 000** elemenata u jednom nizu, **65 536** znakova u jednom stringu. Granice su daleko iznad stvarnog paketa (najveći poznati je ~200 KB sa nekoliko stotina referenci) i padaju kao `CONFIG_PACKAGE_INVALID` sa putanjom, umjesto da se režu.

Ovo **ne** zatvara `-14` (granularni per-array budžeti po polju) — ali uklanja razred napada iz `-13`: 5 MB adversarialnog dokumenta više ne proizvodi neograničenu validacijsku listu, plan i audit red.

## 3. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `config-package-integrity.spec.ts` (13) | parsiranje prstena, legacy ključ, rotacija (oba ključa pouzdana), nepoznat aktivni ključ → `null`, odbačen neispravan unos; imenovan potpis, `unknown_key` ≠ `invalid`, v1 potpis provjeren bilo kojim ključem, `unsigned` vs `no_key`, kontrolni zbir pokriva identitet i ne da se downgrade-ovati |
| unit | `config-package-import-policy.spec.ts` (12) | allowlist (case-insensitive, prazan izvor odbijen), starost (0 = bez limita, granica, besmislena postavka ≠ isteklo), potpis (prsten + nepotpisan = odbijeno; bez prstena = kvačica + step-up; `unknown_key` je svoj bloker), redoslijed blokera, mapiranje bloker → kod |
| unit | `parse-config-package-bounds.spec.ts` (11) | dubina/niz/string/broj čvorova, putanja prekršaja, `CONFIG_PACKAGE_INVALID` na kraju; `exportedAt` (uključujući nepostojeći datum), `sourceVersion`, `packageId`/`signatureKeyId` po formatu, nepoznat `formatVersion` |
| unit | `config-package-import-guard.spec.ts` (12) | odbijanje nepotpisanog uz prsten; `unknown_key` sa imenom ključa u `context`; mijenjana datoteka = checksum, ne potpis; replay sa ledger redom u `context`; source allowlist; starost; kvačica bez prstena; step-up sa `config-import` + redoslijed claim → numeracija + audit `stepUp`; odbijen step-up ne piše ništa; `P2002` → replay; preview = uvoz |
| integracija | `config-package-import.integration.spec.ts` (3) | stvarna PostgreSQL transakcija: jedan ledger red + audit sa `packageId`; drugi uvoz odbijen; **dva paralelna uvoza → tačno jedna verzija**; prethodno zauzet identitet ne ostavlja verziju |
| unit | `step-up-purposes.spec.ts` (+2) | `config-import` je u zatvorenom registru i frontend šalje isto ime |
| frontend | `config-package-import.spec.tsx` (+4, ukupno 11) | nepotpisan uz prsten: nema kvačice, ima hint, uvoz onemogućen; bez prstena: kvačica → dijalog identiteta → `importConfigPackage(request, "123456")`; replay: poruka + bloker, uvoz onemogućen; `unknown_key` nema kvačicu |
| frontend | `config-package-mapping.spec.ts` (+2) | dugme poštuje blokere; step-up se traži samo kad potpis nije provjerljiv |
| frontend | `critical-api-parsers.spec.ts` (+3) | preview parser traži `replay`, `policy`, `blockers` — malformiran odgovor pada, ne renderuje „importable" |

Uz to: dvije nove settings stavke imaju `bs`/`en` naslov i help (katalog podignut sa 525 na **527**), šest novih kodova ima prevod, a blokeri i stanja potpisa imaju svoje prevode (`configVersions.package.blockers.*`, `signatureStates.unknown_key`).

**Registracija integracija:** `run-isolated-integration.mjs` dobija `config-package-import.integration.spec.ts`, a direktorij `src/modules/config-versioning` sada ima isti guard kao `changes/` — svaki `*.integration.spec.ts` u njemu mora biti registrovan. Guard je odmah našao **dva** ranije neregistrovana speca (`shadow-evidence.integration.spec.ts` iz W3.64 i `config-version-number.integration.spec.ts` iz W3.32): oba su se kompajlirala i nikad izvršavala, pa su i registrovana ovim paketom.

**Migracija:** `20271210100000_w365_package_import_ledger` (aditivna: jedna nova tabela, dva FK, tri indeksa; nijedan red se ne prepisuje). Schema sentinel `expectedSchemaMigration` je podignut na nju.

**Bez regresije ugovora:** `-12` (shadow dokaz), `W3.31` (izvoz traži step-up), `W3.32` (identitet i status u transakciji) i `W3.33` (prisustvo redova) ostaju netaknuti. Izvoz sada piše format 2; format 1 paketi se i dalje uvoze, pa starije datoteke ne postaju neupotrebljive. Instalacija bez ključeva se ponaša kao prije, uz jednu razliku: nepotpisan uvoz traži potvrdu identiteta.

## 4. Šta ostaje otvoreno

- **`-14`** (granularni per-array/nested budžeti): globalne granice iz 2.7 pokrivaju razred napada, ali pojedinačna polja (`schema`, `weeklyHours`, `settings`) još nemaju svoje limite; `-14` ostaje otvoren.
- **Retention provenance-a** (`-16`): `importMeta` i dalje nosi kompletne `mappings`/`created`/`skipped`; ledger ga ne povećava, ali ga ni ne skraćuje.
- **Ključevi se još čitaju iz okruženja**, ne iz baze/HSM-a: rotacija je sada moguća bez prekida (prsten), ali je i dalje deploy-akcija. Ako se pokaže potreba za rotacijom bez restarta, to je nova stavka (key store), ne izmjena ovog ugovora.
- **Stepen potpisa po izvoru** (npr. produkcija prihvata samo `production` potpisane ključem koji staging ne posjeduje) nije uveden: allowlist je po imenu okruženja, a povjerenje je po ključu.
