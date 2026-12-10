# W3.57 — `BA-settings-07`: jedna izmjena, jedan ID

**Datum:** 2027-01-27
**Nalaz:** [`BA-settings-07`](../audits/07-settings.md#ba-settings-07--nema-request-linked-audit-korelacije) (nema request-linked audit korelacije, P2)
**Veze:** [`W3.78`](446-w378-ba-clog-14-change-log-correlation.md) (`BA-clog-14`, `requestId`/`causationId`/`idempotencyKey` u change logu), [`W1.6`](338-w16-request-id-input-policy.md) (`x-request-id` politika), [`W3.25`](422-w325-ba-settings-02-cluster-atomic-configuration.md) (realtime bridge preko instanci), [`W3.55`](461-w355-ba-settings-04-install-owned-write-policy.md)/[`W3.56`](462-w356-ba-settings-06-redaction-sentinel.md) (isti choke point za pisanje)
**Migracija:** **nema** — kolona `ChangeLog.requestId` postoji od `W3.78`; ovaj paket je puni sa strane postavki.

## 1. Defekt

Change log zna nositi `requestId` od `W3.78`, ali **settings modul ga nikad nije imenovao**.
`SettingsMutationInput` je imao samo `reason` i `actorUserId`, a `recordChangeLog` je id čitao iz
ambijentalnog request store-a — što je značilo troje:

- **HTTP save** je imao id **slučajno**: `settings.service` ga nije spomenuo, naslijedio se iz
  middleware-a. Ko bi taj put promijenio (recimo da pisanje pređe u `setImmediate`, job ili drugi
  async kontekst), id bi tiho postao `null`, a testovi to ne bi primijetili.
- **Svaki upis koji nije HTTP zahtjev nije imao id uopšte**: čarobnjak za instalaciju, setup
  checklist, `install-rerun` CLI i `apply-settings` CLI pisali su redove sa `requestId = null`. Kritična
  promjena konfiguracije nije se mogla povezati ni s čim.
- **Jedan paket je izgledao kao deset promjena**: `apply-settings` piše ključ po ključ, svaki u svojoj
  transakciji, bez ijednog zajedničkog identifikatora. „Ko je ovo uradio i u sklopu čega?“ nije imalo
  odgovor u logu.

Uz to, realtime događaj (`settings.updated`, `settings.private-metadata.updated`) nije nosio nikakav
id, pa socket klijent nije mogao povezati invalidaciju koju je vidio s redom koji ju je izazvao.

## 2. Rješenje

### 2.1 Jedan `requestId` po operaciji, nikad `null`

Novi `settings-mutation-correlation.ts` razrješava id **jednom**, prije plana:

1. **eksplicitni** id iz `SettingsMutationInput.requestId` (job ili CLI koji zna svoj), inače
2. **ambijentalni** `x-request-id` HTTP zahtjeva (W1.6 politika: do 128 znakova, `A-Za-z0-9._:-`), inače
3. **generisan** `settings-<kind>:<uuid>` — `kind` je `install`, `cli`, `system` ili `request`, pa se iz
   samog id-a vidi kakav je pisac.

Eksplicitan id koji politika ne prihvata se **odbija**, ne zamjenjuje: pozivalac traži **taj** id u logu,
i tiho upisivanje drugog značilo bi da njegova pretraga ne nađe ništa dok sistem tvrdi da je uspio.

```
400 { "code": "SETTING_REQUEST_ID_INVALID",
      "details": { "maxLength": 128, "allowed": "A-Za-z0-9._:-" } }
```

### 2.2 Id ide kroz sve tri površine

`applySettingCommands` razrješava id jednom i prosljeđuje ga `persistSettingValues`-u, koji ga predaje
**svakom** `recordChangeLog` pozivu:

| površina | šta nosi |
|---|---|
| **API odgovor** | `requestId` uz `updatedKeys`/`clearedKeys`/`unchangedKeys`/`revision` |
| **DB log** | `ChangeLog.requestId` na redu za `replace`, `create`, `clear` (`delete`) i na roditeljskom redu čiji `resetDependents` opisuje resetovane ključeve |
| **realtime** | `SettingsUpdatedRealtimePayload.requestId` — u hub-u, na socketu i u Redis bridge-u preko instanci |

`clear` i dependent reset nisu izuzetak: brisanje reda i reset zavisnog ključa dešavaju se u istoj
transakciji i pod istim id-em, pa je „jedan save“ činjenica koju log može dokazati. No-op poziv
(samo `unchanged`) takođe vraća `requestId` — ekran koji ništa nije promijenio i dalje ima trag.

### 2.3 Rolling deploy

Bridge poruka ostaje `version: 1`. `requestId` je **opciono** polje koje parser čita popustljivo: poruka
starije verzije je i dalje upotrebljiva invalidacija, samo **imenuje nijedan zahtjev** (`requestId: null`).
Prisutna vrijednost koja nije string je malformisana poruka i odbija se — pogađanje bi primijenilo
pogrešnu vezu. Nijedan čitalac ne izmišlja id iz sata.

### 2.4 CLI i čarobnjak

- `apply-settings`: jedan `settings-cli:<uuid>` za **cijeli paket**, ispisan na stdout prije upisa, pa
  svih N redova jedne operacije imaju isti id.
- `install-rerun`: jedan `settings-install:<uuid>` za sve ključeve koje vraća na default i ispisuje ga.
- Instalacijski HTTP putevi ne mijenjaju se: ambijentalni id zahtjeva je tačniji od generisanog, pa
  `resolveSettingsRequestId` njega koristi.

### 2.5 Frontend

`SettingsWriteResponse.requestId?` je u tipu (`settings-api.ts`), pa ekran može prikazati ili prijaviti
id podršci. Nema novih korisničkih poruka: `SETTING_REQUEST_ID_INVALID` je greška internog pozivaoca
(UI nikad ne šalje `requestId`), a generički obrazac greške je već pokriva.

## 3. Dokaz

**`settings/settings-request-correlation.spec.ts` — 12 testova:**

| test | garancija |
|---|---|
| ambijentalni id | odgovor = `ChangeLog.requestId` = `requestId` u realtime payloadu |
| broadcast ključ | `settings.private-metadata.updated` nosi isti id |
| eksplicitni id | pobjeđuje ambijentalni (job zna svoj) |
| paket od dva ključa | oba reda isti id, `updatedKeys` oba |
| `clear` | `delete` red nosi id zahtjeva koji je brisao |
| no-op `unchanged` | vraća id, ne piše ni red ni log |
| bez zahtjeva | generisan `settings-*` id, nikad `null`; dvije operacije = dva id-a |
| CLI id | `settings-cli:<uuid>` prolazi kroz `resolveSettingsRequestId` nepromijenjen |
| prioritet | ambijentalni > generisan; `kind` bira prefiks |
| neispravan id | `SETTING_REQUEST_ID_INVALID`, ništa upisano |
| predugačak id | odbijen, ne skraćen |
| dependent reset | roditeljski red (koji nosi reset) ima id operacije |

**`settings/settings-request-correlation.integration.spec.ts` (PostgreSQL) — 3 testa:** ambijentalni id
stvarno stoji u koloni i vraća se kroz `listChangeLogPage` (audit read path); CLI paket od dva ključa i
`clear` dijele jedan id, a tijelo `delete` reda ne sadrži credential; upis bez zahtjeva nikad ne ostavlja
`null`.

**Ostalo:** `to-settings-realtime-payload.spec` +1 (id u payloadu) i `settings-realtime.bridge.spec` +1
(starija poruka bez polja = `null`, `requestId: 42` = odbijeno); suite `settings`+`cli`+`change-log`
**636 prošlo / 38 preskočeno**; frontend `tsc -b`, `eslint`, `prettier`, `vitest src/lib/settings` 83/83.

## 4. Deploy i ponašanje

- **Bez migracije**; kolona i indeksi postoje od `W3.78`.
- **Kompatibilnost:** novi `requestId` u odgovoru je dodatno polje; realtime payload je proširen
  opcionim poljem. Stariji instance tokom rolling deploy-a jednostavno ne prenose id (`null`).
- Redovi upisani prije ovog paketa imaju `requestId = null` — čitač to prikazuje kao „nepoznato“, ne
  popunjava unazad.
- `SETTING_REQUEST_ID_INVALID` je **400** i dešava se prije transakcije: ništa nije upisano.
- Operator sada može: `grep` po `settings-cli:` u change logu da nađe sve što je jedan CLI paket
  promijenio, ili spojiti red sa access-log linijom istog `x-request-id`.

## 5. Verifikacija

```
npx jest src/modules/settings src/cli src/modules/change-log --maxWorkers=1
npx jest src/modules/settings/settings-request-correlation.spec.ts --maxWorkers=1   # 12/12
npx eslint src/modules/settings src/cli
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run test:integration-harness
cd frontend && npx tsc -b && npx eslint . && npx prettier --check . && npm run i18n:check
```
