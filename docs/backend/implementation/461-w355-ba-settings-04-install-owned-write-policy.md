# W3.55 — `BA-settings-04`: „read-only“ je sada pravilo, ne savjet

**Datum:** 2027-01-19
**Nalaz:** [`BA-settings-04`](../audits/07-settings.md#ba-settings-04--read-only-nije-server-side-pravilo) (read-only nije server-side pravilo, P2)
**Veze:** [`W3.24`](421-w324-ba-settings-01-secret-envelope-encryption.md) (isti choke point: svaki upis ide kroz `persistSettingValues`), [`W3.26`](423-w326-ba-settings-03-serialized-configuration-writes.md) (ista mjesta: provjera prije transakcije)
**Migracija:** **nema** — politika je metadata registryja, ne kolona.

## 1. Defekt

`readOnly` je bio komentar u tipu i zastavica u `GET /settings`. `persistSettingValues` ga
nije gledao, pa je svaki klijent sa `settings.write` mogao upisati ključ koji pripada
**čarobnjaku za instalaciju**:

| ključ (primjer) | šta bi lažni upis tvrdio |
|---|---|
| `private.install.profile` | da je odabran paket `full` (iako nije) |
| `private.install.blueprint` / `.policyPack` | da je primijenjen blueprint / policy pack |
| `private.install.slaReview` | da je SLA pregled „confirmed“ |
| `private.install.steps.*.saved` / `.skipped` | da je korak odgovoren ili odgođen |
| `private.install.checklistDismissedAt` | da je post-install checklist zatvoren |

Readiness i checklist čitaju upravo te markere, pa je jedan `PUT` mogao proizvesti ekran koji
opisuje instalaciju koja se nije dogodila. Nalaz je govorio o „deset install-owned ključeva“;
registry ih nakon ekspanzije mapi ima **41** (5 vrijednosti + 36 markera), i svi su bili
jednako dostupni.

## 2. Rješenje

### 2.1 Jedna činjenica, dva čitača (`settings.types.ts`)

```ts
type SettingWritePolicy = 'registry' | 'workflow';   // default: 'registry'
type SettingsWriteSource = 'admin' | 'install' | 'system'; // default: 'admin'
```

Definicija kaže **ko** smije pisati (`writePolicy`); listing registryja iz toga **izvodi**
`readOnly`, pa se zastavica za ekran i pravilo za API više ne mogu razići. U definicijama se
koristi `...workflowOnly` (`registry/workflow-only.ts`) — jedanaest spready na dva fajla umjesto
deset ponovljenih `readOnly: true` koji ništa ne znače.

### 2.2 Provjera na jednom mjestu, prije transakcije

`persistSettingValues` — jedina funkcija kroz koju prolaze pojedinačni upis, batch, CLI i
čarobnjak — sada radi:

```ts
const source = options.source ?? 'admin';
assertSettingsWritableBy(items.map((item) => item.definition), source); // prije validacije
```

- `source === 'admin'` (što znači: `PUT /settings`, `PUT /settings/batch`, `apply-settings` CLI)
  → `SettingsError(SETTING_READ_ONLY)` sa `details { keys, writePolicy: 'workflow', source }`,
  mapiran na **403** (`ForbiddenException`). Stabilan kod, ne 400: vrijednost može biti ispravna —
  ovaj klijent je ne smije pisati.
- Batch je **all-or-nothing**: provjera ide preko svih ključeva prije prve naredbe, pa batch
  „uredi ovo, i usput ovaj install ključ“ ne upiše ni pola. Bez toga bi uredni ključevi ostali
  upisani, a greška govorila o drugom ključu.
- `source: 'install' | 'system'` pušta upis i **ostaje u tragovima** (2.3).

### 2.3 Provinijencija u change logu

`buildSettingChangeLogDiff` dobija `writeSource` i, samo kad nije `admin`, dodaje ga u `after`
snimku i kao diff liniju `add /writeSource`. Običan administratorski upis ostaje **bajt identičan**
kao prije — nema polja koje je uvijek prazno, nema nove buke u 6.000+ zapisa change loga.

Zato „ko je postavio install profile“ ima odgovor u logu: `install` (čarobnjak, CLI rerun) ili
`system` (checklist dismissal), uz `actorUserId` i razlog koji su već bili tu.

### 2.4 Ko piše svojim putem

| put | izvor | napomena |
|---|---|---|
| `InstallStepSkipService` | `install` | „Podesi kasnije“ markere |
| `InstallRerunService` + `cli/install-rerun` | `install` | ponovno otvaranje čarobnjaka briše markere |
| `SetupChecklistService.dismiss` | `system` | dashboard, ne čarobnjak — i to je istina |
| `persistInstallMarker` / `upsertInstallSetting` | (bypass) | već postojeći put čarobnjaka; nije dirao `SettingsService` |
| `InstallProfileService`, sekcije, addons, SMTP, identity | `registry` | pišu obične ključeve, politika ih ne dira |

CLI `apply-settings` (uvoz config paketa) **odbija** workflow ključ u `planSettings`, zajedno sa
svim ostalim nevažećim ključevima i prije ijednog upisa. Config paketi već izuzimaju
`private.install.` prefiks; sada to isto vrijedi i kad paket dođe izvana.

### 2.5 Frontend

`SETTING_READ_ONLY` → `errors.settingReadOnly` (bs/en): „Ova postavka se mijenja kroz čarobnjak za
instalaciju, ne kroz registar postavki.“ Ekran i dalje ne crta editor (`readOnly`), ali sada i
klijent koji zaobiđe ekran dobija rečenicu koja objašnjava zašto, umjesto generičkog „provjerite
unos“.

## 3. Dokaz

**`settings/settings-read-only.spec.ts` — 8 testova:**

| test | garancija |
|---|---|
| inventar | workflow ključevi su tačno `private.install.*` (41), ništa izvan prefiksa |
| registry listing | `readOnly === (writePolicy === 'workflow')` za svaki ključ; običan ključ je `registry`/`false` |
| pojedinačni upis | `SETTING_READ_ONLY` + `details.keys`; nema reda, nema change-log zapisa |
| batch | odbijen u cjelini — ni uredni ključ iz istog zahtjeva nije upisan |
| install put | upis prolazi, `after.writeSource = 'install'`, diff linija `/writeSource` |
| admin put | nema `writeSource` polja ni linije (stari ugovor netaknut) |
| HTTP | obje rute (`PUT /settings`, `PUT /settings/batch`) → `ForbiddenException` 403 sa kodom |
| regresija | običan ključ se i dalje sprema kroz isti kontroler |

**Ostalo:** `apply-settings.spec` +1 (paket sa install ključem se odbija bez ijednog upisa);
`settings`+`cli`+`install`+`setup-checklist`+`change-log` suite **901 prošlo / 35 preskočeno**;
instalacijski spekovi koji su markere pisali direktno sada idu kroz
`harness.saveInstallMarker` (isti put kao produkcijski čarobnjak).

## 4. Deploy i ponašanje

- **Bez migracije.** Nijedan red se ne mijenja; politika je u registryju.
- **Kompatibilnost:** `GET /settings` dobija polje `writePolicy` pored `readOnly`, koje ostaje
  isto. `PUT /settings` za install ključ sada vraća **403 `SETTING_READ_ONLY`** — to je namjerna
  promjena ugovora i jedini način da nalaz bude zatvoren.
- Instalacijski tok nije oslabljen: čarobnjak, „Podesi kasnije“, rerun i checklist pišu dalje,
  samo sada sa izvorom u logu.
- Ako instalacija ima skriptu koja je dosad „popravljala“ install markere kroz API, mora koristiti
  odgovarajući tok (`POST /install/*` ili `install-rerun` CLI) — i to je poenta.

## 5. Verifikacija

```
npx jest src/modules/settings src/cli src/modules/install src/modules/setup-checklist src/modules/change-log --maxWorkers=1
npx eslint src/modules/settings src/cli src/modules/install src/modules/setup-checklist
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run test:integration-harness
cd frontend && npx tsc -b && npx eslint . && npx prettier --check . && npm run i18n:check
```
