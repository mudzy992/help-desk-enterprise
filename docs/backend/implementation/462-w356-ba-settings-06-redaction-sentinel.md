# W3.56 — `BA-settings-06`: marker za skriveno nije vrijednost

**Datum:** 2027-01-20
**Nalaz:** [`BA-settings-06`](../audits/07-settings.md#ba-settings-06--redaction-sentinel-nije-zaštićen-na-writeu) (redaction sentinel nije zaštićen na writeu, P2)
**Veze:** [`W3.24`](421-w324-ba-settings-01-secret-envelope-encryption.md) (secret je ciphertext, a read ga rediguje), [`W3.55`](461-w355-ba-settings-04-install-owned-write-policy.md) (isti choke point i ista granica: pravilo prije transakcije), [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (change-log op model, sada i `delete`)
**Migracija:** **nema** — mijenja se ugovor pisanja, ne tabela.

## 1. Defekt

`GET /settings` vraća za svaki pohranjeni secret literal **`[REDACTED]`** — to je jedino što ekran
smije vidjeti. Ali `persistSettingValues` je taj literal primao kao i svaku drugu vrijednost:

- `validateSettingValue` je za `valueType: 'string'` provjeravao samo tip (i `allowedValues`), pa je
  `[REDACTED]` bio „ispravan string“;
- upis je prolazio kroz `toStoredSettingValue`, koji secret **enkriptuje** — dakle marker je postajao
  stvarna, šifrovana lozinka;
- change log je, ispravno, redigovao i staru i novu vrijednost — pa incident **nije ostavljao trag**
  koji pokazuje šta je izgubljeno.

Praktičan put do kvara nije zlonamjeran klijent, nego **read-modify-write**: ekran ili skripta
pročitaju registry, promijene jedno polje i pošalju sve natrag (`PUT /settings/batch`). SMTP
password, webhook secret i bind lozinka su u tom payloadu bili `[REDACTED]`, pa ih je „snimanje
ekrana“ zamijenilo markerom: autentikacija na poštu i integracije prestane raditi, a log kaže samo
da su tri secreta „updated“. Config paket izvezen iz redigovanog čitanja (`apply-settings` CLI) imao
je isti efekat, bez ijednog ekrana.

## 2. Rješenje

### 2.1 Marker je rezervisan, za svaki ključ

`isReservedSettingValue` (`settings.redaction.ts`) prepoznaje marker — i to iz **istog literala**
koji koristi `common/redaction/sensitive-value-policy.ts` (`redactedValue`), da se dvije kopije ne bi
razišle. `assertSettingValueWritable` odbija ga u `persistSettingValues`, **prije** transakcije, za
sve pisce (API, batch, CLI, čarobnjak) i za **sve** ključeve, ne samo secrete: običan string koji je
jednak markeru je na sljedećem čitanju nerazlučiv od „redigovano“, a jedno pravilo se drži lakše od
dva.

```json
400 { "code": "SETTING_VALUE_RESERVED",
      "details": { "key": "private.smtp.password",
                   "reservedValue": "[REDACTED]", "action": "unchanged" } }
```

Poruka imenuje izlaz (`action: "unchanged"`), jer klijent koji je poslao marker očigledno **nije**
mislio da upiše marker.

### 2.2 Tri komande umjesto jednog polja

`SettingWriteCommand` (`settings-write-commands.ts`) ima eksplicitan `action`:

| action | vrijednost | šta se dešava |
|---|---|---|
| `replace` (default) | obavezna | validira se, marker se odbija, red se upisuje |
| `clear` | zabranjena | red se **briše**, ključ pada na default (secret postaje *unset*) |
| `unchanged` | zabranjena | ključ je prihvaćen i **ništa se ne piše** |

`unchanged` je ono što read-modify-write klijent treba da pošalje za secrete koje nije ponovo
utipkao. Bez njega bi jedini izbor bio „pošalji marker“ (defekt) ili „izostavi ključ“ (klijent ne
zna je li ključ uopšte prihvaćen). Odgovor zato ima tri korpe:

```json
{ "updatedKeys": ["public.branding.organizationName"],
  "clearedKeys": ["private.smtp.password"],
  "unchangedKeys": ["private.auth.adBindPassword"],
  "resetDependents": [], "revision": 42 }
```

Kontradikcija je greška, ne pretpostavka: `replace` bez vrijednosti, `clear`/`unchanged` sa
vrijednošću i nepoznata akcija daju **`SETTING_WRITE_COMMAND_INVALID`** (400) sa
`details.reason = value_required | value_not_allowed | unknown_action`, i ništa se ne upisuje.

### 2.3 `clear` je `delete`, ne `update`

Brisanje reda je promjena koju change log mora umjeti imenovati. `buildSettingChangeLogDiff` sada
prima `action: 'delete'`, `before` je stanje koje je postojalo (secret redigovan), `after` je **prazan
objekat** — invarijanta iz [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) („delete bez before je
kontradikcija“) ostaje netaknuta, a
`changes` su `remove` linije. Nema više zapisa „vrijednost je postala `null`“ koji čitaocu ne kaže
da je red obrisan.

`clear` ključa koji nema red je **no-op**, ne audit zapis: retry ili „očisti sve“ iz skripte ne
pravi šum u logu, a `clearedKeys` sadrži samo ključeve kojima je red zaista postojao. Ako se
pohranjeni secret ne može dešifrovati, `clear` i dalje prolazi — blokirati popravku zato što je
vrijednost nečitljiva bilo bi obrnuto od svrhe.

### 2.4 CLI i čarobnjak

`apply-settings` CLI odbija marker u `planSettings`, zajedno sa svim ostalim neispravnim ključevima i
**prije** prvog upisa — config paket izvezen iz redigovanog čitanja se ne može „uvoziti nazad“.
`InstallSettingsSectionService` je to već radio (preskakao je marker), pa čarobnjak nije mijenjan;
sada je pravilo u zajedničkom sloju, a ne u jednoj sekciji.

### 2.5 Frontend

Dva nova stabilna koda imaju svoje rečenice (bs/en): `SETTING_VALUE_RESERVED` →
`errors.settingValueReserved` („Ovo je oznaka skrivene vrijednosti, ne stvarni podatak…“) i
`SETTING_WRITE_COMMAND_INVALID` → `errors.settingWriteCommand`. Ekran za secrete i dalje šalje samo
ono što je operator utipkao (prazno polje = bez upisa), pa se ponašanje UI-a ne mijenja — mijenja se
odgovor za klijenta koji je pokušao marker.

## 3. Dokaz

**`settings/settings-redaction-sentinel.spec.ts` — 12 testova:**

| test | garancija |
|---|---|
| čitanje | secret se vraća kao `value: '[REDACTED]'`, `isSet: true` |
| marker kao secret | `SETTING_VALUE_RESERVED` + `details.key`, nema reda, nema change-log zapisa |
| marker kao običan ključ | isto odbijen — pravilo nije po vidljivosti |
| round-trip sa `unchanged` | envelope **bajt identičan** prije i poslije, `unchangedKeys` tačan |
| `clear` secreta | red obrisan, `clearedKeys`, log `action: 'delete'`, `after: {}`, `before.value` redigovan, `isSet: false` |
| `clear` bez reda | no-op, `clearedKeys: []`, nula zapisa u logu |
| tri kontradikcije | `value_required` / `value_not_allowed` ×2, ništa upisano |
| batch sa markerom | all-or-nothing — ni uredni ključ nije upisan |
| mješoviti batch | `updatedKeys`/`clearedKeys`/`unchangedKeys` u jednom odgovoru |
| HTTP | 400 `SETTING_VALUE_RESERVED` na `PUT /settings`; `clear` prolazi i briše red |

**Ostalo:** `apply-settings.spec` +1 (paket sa `[REDACTED]` se odbija bez ijednog upisa);
`settings`+`cli`+`install`+`setup-checklist`+`change-log` suite **911 prošlo / 35 preskočeno**;
frontend `tsc -b`, `eslint`, `prettier --check`, `i18n:check` (paritet bs/en).

## 4. Deploy i ponašanje

- **Bez migracije.** Nijedan red se ne mijenja; mijenja se šta je dopušteno upisati.
- **Kompatibilnost:** `PUT /settings` i `PUT /settings/batch` i dalje primaju `{key, value}` — to je
  `replace`. Novo je da `value` smije izostati **samo** uz `clear`/`unchanged`, i da marker više nije
  vrijednost. Klijent koji je do sada slao marker dobija **400** umjesto tihog kvara integracije —
  to je namjerna promjena ugovora i jedini način da nalaz bude zatvoren.
- Odgovor dobija `clearedKeys` i `unchangedKeys`; postojeći `updatedKeys`/`resetDependents`/
  `revision` ostaju.
- `clear` je prvi način da se secret **ukloni** kroz API (dosad je mogao samo biti zamijenjen drugim
  secretom); UI za to nije dio ovog paketa, ruta jeste.
- Postojeći red koji je već zatrovan markerom (prije ovog paketa) čita se kao `isSet: true`; lijek je
  jedan `clear` ili `replace`, i oba sada rade ono što piše.

## 5. Verifikacija

```
npx jest src/modules/settings src/cli src/modules/install src/modules/setup-checklist src/modules/change-log --maxWorkers=1
npx jest src/modules/settings/settings-redaction-sentinel.spec.ts --maxWorkers=1   # 12/12
npx eslint src/modules/settings src/cli
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run test:integration-harness
cd frontend && npx tsc -b && npx eslint . && npx prettier --check . && npm run i18n:check
```
