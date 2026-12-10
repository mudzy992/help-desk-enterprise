# W3.80 — `BA-clog-16`: budžet za JSON diff na write strani

**Datum:** 2026-11-25
**Nalaz:** [`BA-clog-16`](../audits/43-change-log.md#13-determinizam-i-runtime-json) (runtime ne ograničava JSON tip, dubinu, node count, string/serialized bytes ili cikluse, P3)
**Veze:** [`W3.19`](416-w319-ba-clog-03-recorder-invariants.md) (invarijante reda), [`W3.20`](417-w320-ba-clog-04-central-redaction.md) (redakcija prije upisa), [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (append-only lanac), [`W3.75`](443-w375-ba-clog-11-versioned-diff-parser.md) (limit je bio odgođen na ovaj paket), [`W3.76`](444-w376-ba-clog-12-change-log-retention.md) (storage budžet), [`W3.77`](445-w377-ba-clog-13-compact-change-log-diff.md) (kompaktan zapis)
**Migracija:** **nema** — ništa se ne dodaje u šemu; budžet je runtime ugovor.

## 1. Defekt

`buildChangeLogDiff` je kanonikalizovao pa diffao ono što mu je dato, a `recordChangeLog` je taj isti objekat redigovao,
hashirao i upisao. Nijedan korak nije pitao **šta** je to što dobija. TypeScript tip `JsonValue` je obećanje o obliku, ne
runtime garancija, pa je prvi koji bi primijetio lošu vrijednost bio stack, heap ili kolona:

- **ciklus** — kanonikalizator (`canonicalize-json.ts`) nema `visited` set, pa objekat koji sadrži sebe nikad ne završi;
- **dubina** — 40 000 nivoa je legalan JS objekat, a nelegalan za rekurzivni prolaz: `RangeError: Maximum call stack size exceeded`
  iz auditora, u sredini tuđe transakcije (a transakcija se onda vraća sa greškom koja ne imenuje ni entitet ni putanju);
- **tip** — `JSON.stringify(NaN)` tiho piše `null`, `Date` se serijalizuje kao string, `BigInt` baca `TypeError`,
  `undefined` **nestaje**. U prvom slučaju u bazu ode stanje koje niko nije napisao, a `before`/`after` i `changes`
  mogu se razići **poslije** upisa — red tvrdi jednu promjenu, a čuva drugu;
- **veličina** — jedan 200 MB string ili 300 000 ključeva pretvara audit red u nešto što nijedan čitač ne može straničiti;
  `W3.76` storage budžet tada zvoni **poslije** štete, umjesto da postojeća granica spriječi upis.

Praktično: nalaz nije bio „nema limita u dokumentaciji“ — limit nije postojao **u kodu**, i to na mjestu kroz koje prolazi
svaki audit zapis u sistemu.

## 2. Rješenje

### 2.1 Granice

`change-log-diff-budget.ts` mjeri i odbija, sa dvije poruke i dva koda:

| kod | kada | primjer poruke |
|---|---|---|
| `CHANGE_LOG_DIFF_NOT_JSON` | vrijednost nije JSON: ciklus, `NaN`/`Infinity`, `BigInt`, `undefined`, funkcija, `Date`, instanca klase | `after at value.since: an object is not a plain JSON object` |
| `CHANGE_LOG_DIFF_BUDGET_EXCEEDED` | dubina, broj čvorova, dužina stringa/ključa ili serializovani bajtovi | `before exceeds the change-log diff budget: a 300000-character string at value (limit 262144 characters); nothing was written` |

Granice (`changeLogDiffLimits`) i zašto baš te:

| granica | vrijednost | zašto |
|---|---|---|
| `maximumDepth` | **32** | daleko ispod stack-a, daleko iznad najdubljeg dokumenta u proizvodu (najdublji je ~8: `schemaVersion → settings → ključ → value`) |
| `maximumNodes` | **50 000** | snapshot konfiguracije sa svakim settingom, formom i šablonom i dalje staje; vrijednost sa više listova od toga je dokument, ne diff dokumenta |
| `maximumStringLength` | **262 144** | jedan string smije biti cijeli serijalizovani registry (e-mail registry je već ~20 KB), ali ne fajl |
| `maximumSerializedBytes` | **1 048 576** | cijeli red, `before` i `after` **zajedno**; plafon, ne meta — politika je `W3.76` report i nju podešava operater |

Prve dvije vrijednosti su namjerno „velike za normalan rad, male za nesreću“: `W3.67` već ima svoj `diffMaxChanges`
(5 000 promjena) za ono što korisnik **vidi**, a ovaj budžet gleda ono što se **upisuje**.

### 2.2 Mjerenje bez `JSON.stringify`

Bajtovi se računaju tokom istog prolaza: svaki skalar doprinosi svoju serijalizovanu dužinu (uz escape), svaki ključ
svoje ime u navodnicima plus `:` i zarez, svaki kontejner svoje zagrade. `utf8Bytes` koristi `Buffer.byteLength` nad
`JSON.stringify(stringa)` — dakle tačno ono što bi string koštao — ali se **cijeli payload nikad ne serijalizuje** da bi se
izmjeriо. To je važno: `JSON.stringify` nad 200 MB vrijednošću je upravo ono što je padalo, pa mjerenje koje gradi string
ne bi bilo granica nego drugi oblik istog kvara.

Prolaz je **iterativan** (eksplicitni stack `Frame`), sa lancem predaka po kontejneru — isti oblik koji `readJsonValue`
koristi na read strani. Zato:

- ciklus se **odbija** (`the value contains itself`) umjesto da iscrpi stack;
- **dijeljeno dijete je legalno**: `{ left: shared, right: shared }` nije ciklus, to je DAG, i JSON ga uredno predstavlja —
  provjera gleda samo pretke, ne sve posjećene;
- dubina košta heap, ne call frame, pa `depth: 33` daje poruku, a ne `RangeError`.

Put do greške je ograničen na **160 znakova** (`maximumQuotedPathLength`): poruka koja imenuje putanju je korisna, poruka
koja reprodukuje payload nije.

### 2.3 Gdje se zove

Na **dva** mjesta, i oba su prije prve posljedice:

1. `buildChangeLogDiff` — **prije** `canonicalizeJson`, jer kanonikalizator je prvi koji rekurzira nad vrijednošću; da
   guard stoji poslije, pao bi onaj koga čuvamo.
2. `recordChangeLog` — **prva naredba**, prije redakcije, prije hash-a lanca i prije ijednog upita. Ovo pokriva pozivaoca
   koji je diff sastavio ručno i svaku vrijednost koja postoji tek u sastavljenom payloadu; zato odbijeni diff ne ostavlja
   ni red, ni chain zapis, ni advisory lock, ni pročitan head particije.

### 2.4 Šta je budžet našao odmah

Strogo pravilo za `undefined` pokazalo je stvarnu grešku van change-log modula: `projectConfigSnapshotToScopes` je
sekciju van scopea postavljao na `templates: undefined`. `JSON.stringify` takav ključ **tiho briše**, pa je diff mjerio
payload sa ključem, a upisivao payload bez njega. Sekcija se sada **izostavlja** (`apply-config-snapshot.ts` to već radi
na isti način), pa je „nije prikupljeno“ odsutan ključ, a ne ključ sa vrijednošću koja nestaje.

### 2.5 Šta klijent dobije

Odbijanje je `ChangeLogError` sa svojim kodom. Za settings — jedino mjesto gdje klijent može poslati vrijednost dovoljno
veliku da dodirne budžet (API tijelo je ograničeno na 512 kB, ostali upisi imaju svoje `maximumBodyLength` limite) — kod se
prevodi u **422** `SETTING_CHANGE_LOG_REFUSED` sa `details.changeLogCode`. 400 bi rekao „zahtjev je malformiran“ (nije),
500 bi sakrio odbijanje iza „internal error“ (netačno: ništa nije puklo, vrijednost se ne može zapisati). Za ostale module
refusal ostaje interna greška, jer do nje tamo dolazi samo payload koji je sastavio server.

## 3. Dokaz

**`change-log/change-log-diff-budget.spec.ts` — 18 testova:**

- mjerenje normalnog payloada (dubina/čvorovi/bajtovi/string > 0) i prihvatanje;
- ciklus → `CHANGE_LOG_DIFF_NOT_JSON` + „contains itself“; **dijeljeno dijete** prihvaćeno;
- `NaN`, `Infinity`, `BigInt`, `Date`, `undefined`, funkcija, instanca klase → `CHANGE_LOG_DIFF_NOT_JSON` sa razlogom;
- dubina 37 → `CHANGE_LOG_DIFF_BUDGET_EXCEEDED`, i to kroz `buildChangeLogDiff` (dokaz da guard ide prije kanonikalizacije);
- 50 001 čvor → odbijeno; string od 262 145 znakova → odbijeno uz „characters“;
- dvije polovine od kojih je svaka legalna sama, a zajedno prelaze bajt-budžet → odbijeno (mjerenje je **zajedničko**);
- poruka odbijanja je < 400 znakova i za duboko ugniježđenu grešku (putanja je ograničena);
- `recordChangeLog` sa ciklusom i sa payloadom preko bajt-budžeta: `created === []` i `{ lock: 0, head: 0 }` — nijedan
  upit nije izvršen; legalan payload se i dalje upisuje.

**`settings/map-settings-error.spec.ts` — 4 testa:** oba koda → `SettingsError` `SETTING_CHANGE_LOG_REFUSED` sa
`details.changeLogCode`, pa 422 sa istim tijelom; `CHANGE_LOG_REASON_REQUIRED` ostaje 400; nepoznata greška se ne prisvaja.

**`config-versioning/project-config-snapshot-to-scopes.spec.ts` — 4 testa (1 nov):** sekcija van scopea je **odsutna**
(`Object.keys` je ne sadrži), a serijalizovani oblik je isti kao ranije — dakle ponašanje čitača se nije promijenilo.

**Širi suite:** `change-log` **36 suita / 335 prošlo** (23 preskočeno); `change-log` + `settings` +
`config-versioning` + `tickets` + `routing` + `sla` + `knowledge-base` + `templates` + `install` —
**403 suite / 2447 prošlo** (135 preskočeno, 0 padova).

**Puni backend suite:** dva prolaza sa `--maxWorkers=1` (heap 2048 MB) — **387 prošlo / 54 preskočeno**
(2714 testova) i **386 prošlo / 55 preskočeno** (2238 testova), **0 padova** u oba. Jedan prolaz sa heap-om
4096 nad cijelim skupom u ovom sandboxu (3,9 GB RAM-a) pada na heap limit prije kraja, pa je suite pokrenuta
u dva prolaza; nijedan pad nije viđen ni u prvom (321 suita do prekida). Frontend nije mijenjan, ali je gate
pokrenut: `tsc -b`, `prettier --check .`, `eslint .`, `i18n:check` (`4784` ključa u oba jezika) i
`vitest run` — **493 fajla / 2018 prošlo**.

## 4. Deploy i ponašanje

- **Bez migracije** i bez nove kolone: budžet je funkcija koja se poziva, ne stanje u bazi.
- **Kompatibilnost:** svaki payload koji je do sada prolazio i dalje prolazi — granice su iznad svega što proizvod
  legitimno upisuje (najveći stvarni string u testovima je e-mail registry od 20 486 znakova, najveći snapshot 3 204
  čvora / 101 KB po strani). Jedina promjena ponašanja je za vrijednost koja **nije** JSON ili je preko granice: ranije bi
  pala u kanonikalizatoru, hash-u ili koloni, sada pada prije svega toga i imenuje razlog.
- **Cijena:** jedan iterativni prolaz preko `before`/`after` po upisu (bez alokacije stringa), plus jedan preko već
  sastavljenog payloada. Nema dodatnih upita; `recordChangeLog` sa odbijenim payloadom ne izvrši **nijedan**.
- **Šta budžet ne tvrdi:** ne tvrdi da je red „mali“ — to je `W3.76` report i politika operatera. Tvrdi da red nikad nije
  neupisiv: nema ciklusa, nema tihe transformacije tipa i nema vrijednosti koja ruši čitač.

## 5. Verifikacija

```
npx jest src/modules/change-log/change-log-diff-budget.spec.ts --maxWorkers=1        # 18/18
npx jest src/modules/settings/map-settings-error.spec.ts --maxWorkers=1             # 4/4
npx jest src/modules/config-versioning/project-config-snapshot-to-scopes.spec.ts    # 4/4
npx jest src/modules/change-log --maxWorkers=1                                      # 335 prošlo (36 suita)
npx jest src/modules/change-log src/modules/settings src/modules/config-versioning \
  src/modules/tickets src/modules/routing src/modules/sla src/modules/knowledge-base \
  src/modules/templates src/modules/install --maxWorkers=1                          # 2447 prošlo (403 suite)
npx eslint src/modules/change-log src/modules/settings src/modules/config-versioning
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run db:migration-policy:check
node scripts/check-backend-findings.mjs && node scripts/check-docs-content.mjs
cd frontend && npx tsc -b && npx prettier --check . && npx eslint . && npm run i18n:check && npx vitest run
```

Rezultati ovog paketa: `tsc -b` čist (samo pre-existing `TS2835` šum u spec fajlovima, koji postoji i na
`master`-u), `eslint` nad izmijenjenim fajlovima **0 grešaka / 0 upozorenja**, `nest build` prolazi,
`db:validate` (šema validna), `db:migration-policy:check` (**152** migracije, bez nove),
`wiring:check` (**99** controllera / **641** ruta), `audit:traceability` **698/698** (453 zatvoreno /
245 otvoreno), `check-docs-content` OK.
