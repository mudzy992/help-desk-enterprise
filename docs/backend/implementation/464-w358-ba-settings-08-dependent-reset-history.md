# W3.58 — `BA-settings-08`: reset zavisnog ključa ima svoju istoriju

**Datum:** 2027-02-03
**Nalaz:** [`BA-settings-08`](../audits/07-settings.md#ba-settings-08--dependent-reset-je-samo-parent-metadata) (dependent reset je samo parent metadata, P2)
**Veze:** [`W3.57`](463-w357-ba-settings-07-settings-request-correlation.md) (`requestId` kroz API/log/realtime), [`W3.78`](446-w378-ba-clog-14-change-log-correlation.md) (`causationId`), [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (op model i `delete`), [`W3.20`](417-w320-ba-clog-04-central-redaction.md) (redakcija prije upisa), paket 5.3.3 (D7: reset zavisnih postavki)
**Migracija:** **nema** — koriste se postojeće kolone (`ChangeLog.id`, `causationId`, `requestId`).

## 1. Defekt

Kad administrator isključi postavku od koje druge zavise, server ih u istoj transakciji resetuje
(`disable`, `reset_to_default`, ili brisanje kad ključ nema default). Sve što je o tome ostajalo u
change logu bila je **jedna linija u roditeljskom zapisu**:

```json
"after": { "resetDependents": [{ "key": "private.edgeExtension.ws.enabled", "action": "disable" }] }
```

Zapis za *taj* ključ nije postojao — `writeSetting(..., skipChangeLog: true)` ga je preskakao, a brisanje
je radilo `deleteMany` bez zapisa. Posljedice:

- istorija konkretnog zavisnog ključa nije pokazivala **ništa**: ni ko, ni kada, ni zašto, ni prije/poslije;
- „ko je isključio ovaj ključ?“ moglo se odgovoriti samo čitanjem svih roditeljskih zapisa i nadanjem da
  se lista resetova nije u međuvremenu promijenila;
- entity-centric upit („sve o `private.edgeExtension.remote.enabled`“) nije vraćao odluku koja ga je
  zaista promijenila;
- brisanje zavisnog secreta nije ostavljalo nikakav trag o brisanju.

## 2. Rješenje

### 2.1 Reset je promjena tog ključa, pa ima svoj zapis

`persistSettingValues` više ne preskače log za resetove. Svaki reset piše **svoj** red u istoj
transakciji, sa istim razlogom i akterom kao roditelj:

| reset akcija | zapis djeteta |
|---|---|
| `disable` / `reset_to_default` | `action: 'update'` (ili `create` kad red nije postojao), `before`/`after` sa redigovanim vrijednostima |
| `delete` (secret ili ključ bez defaulta) | `action: 'delete'`, `before` = postojeće stanje (secret → `[REDACTED]`), `after = {}` |

Roditeljski zapis **zadržava** sažetak `resetDependents` — on je i dalje odgovor na „šta je ova
promjena povukla za sobom“, a sada je i dvosmjerna veza: roditelj nabraja djecu, dijete imenuje
roditelja.

### 2.2 Tri veze, tri različita pitanja

Dijete imenuje uzrok na tri načina, i svaki odgovara na nešto drugo:

| polje | gdje | odgovara na |
|---|---|---|
| `causationId` | kolona | **koji red** je ovo izazvao (preživi svako kasnije preimenovanje ključa) |
| `after.causedBy` | diff | **koji ključ** — čitljivo bez ijednog dodatnog upita |
| `after.batchId` | diff | **koja operacija** — isto i na roditelju i na svakoj sestri |

Uz `requestId` iz `W3.57` (koji HTTP zahtjev ili job), red sada nosi sve što jedan incident treba.
`batchId` (`settings-batch:<uuid>`) se piše **samo kad ima šta da se grupiše**: običan upis jednog
ključa je već jedan red i ne dobija polje koje bi samo sebe imenovalo.

Da bi `causationId` mogao da pokaže na roditelja, `recordChangeLog` sada vraća **id** upisanog reda
(`{ id }`) — do sada je vraćao `void`, pa veza nije bila moguća bez naknadnog traženja reda po vremenu.

### 2.3 Čitanje: upit po ključu vraća uzrok i batch

`listChangeLogPage` je proširen sa dva polja koja popunjava **jedan** dodatni upit za cijelu stranicu
(i to samo ako neki red imenuje uzrok):

```ts
{ entityId: 'private.edgeExtension.ws.enabled',
  requestId: 'req-…', causationId: 'clrow_…',
  causedBy: 'private.edgeExtension.enabled', batchId: 'settings-batch:…' }
```

`causedBy` se **ne izmišlja**: ako red koji je uzrok više ne postoji, polje ostaje `null` iako
`causationId` stoji — id je činjenica koju je red zapisao, a subjekt nije nagađanje. Isto važi za redove
koji nemaju uzrok: `causedBy` i `batchId` su `null`, i to je tvrdnja, ne praznina.

## 3. Dokaz

**`settings/settings-dependent-reset-history.spec.ts` — 6 testova:** jedan zapis po reset ključu (plus
roditelj, ništa više); svako dijete nosi `causationId` roditelja, isti `requestId`, isti razlog i aktera,
`after.causedBy` i `after.batchId`, uz `add` linije `/causedBy` i `/batchId`; `reset_to_default` dijete
ima stvaran `before`/`after` (`update`, vrijednost se vidi); `delete` dijete za secret ima `action:
'delete'`, `after = {}`, `before.value = '[REDACTED]'` i tijelo bez plaintexta; običan upis **ne** dobija
`batchId`; dva roditelja u jednom save-u dijele batch; i završni test postavlja isto pitanje koje postavlja
audit — po reset ključu: akter, razlog, request, batch, causedBy, uz potvrdu da `causationId` pokazuje na
roditeljski red i da roditelj nabraja to dijete.

**`change-log/change-log-causation-read.spec.ts` — 3 testa:** stranica sa djetetom dobija `causedBy` i
`batchId` uz tačno **jedan** dodatni upit (`where: { id: { in: [...] } }`); red bez uzroka ne izaziva
nikakav dodatni upit i vraća `null`; kada red-uzrok više ne postoji, `causedBy` je `null` iako
`causationId` stoji.

**`settings/settings-dependent-reset-history.integration.spec.ts` (PostgreSQL) — 2 testa:** reset
zaista ima **svoj red** u tabeli (po jedan za svaki reset ključ, svi sa istim `requestId`, `causationId`
= roditelj i `after.batchId`), a `listChangeLogPage` na upit po tom ključu vraća `causedBy`, `batchId`,
`requestId` i razlog; roditeljski `resetDependents` sažetak ostaje u skladu sa redovima koji su upisani.

**Prilagođeni testovi postojećeg ponašanja:** `settings.dependencies.spec` je ažuriran na novi ugovor
(„jedan zapis po ključu“, `causationId`/`batchId` na djeci) i na tvrdnju da odbijeni upis **ne dodaje**
nijedan red. Suite `settings`+`change-log`+`cli` **645 prošlo / 40 preskočeno**,
`install`+`setup-checklist`+`privacy`+`security`+`websocket`+`addons` **1033 prošlo / 94 preskočeno**.

## 4. Deploy i ponašanje

- **Bez migracije.**
- **Više redova po save-u:** promjena koja resetuje N zavisnih sada piše `1 + N` redova umjesto jednog.
  To je namjerna cijena; zapisi su mali (`changes` nose samo `op`/`path`, vrijednosti su u `before`/`after`).
- Redoslijed: roditelj se piše prvi, pa djeca — `causationId` pokazuje na već upisan red u istoj
  transakciji; ako transakcija padne, ne ostaje ništa.
- Stariji redovi (prije ovog paketa) nemaju djece; njihov `resetDependents` sažetak ostaje jedini trag, i
  to je tačno ono što piše u njima — čitač ne popunjava historiju unazad.
- Secret vrijednost se nikad ne pojavljuje: dijete prolazi kroz istu redakciju kao roditelj (`W3.20`).

## 5. Verifikacija

```
npx jest src/modules/settings src/modules/change-log src/cli --maxWorkers=1
npx jest src/modules/settings/settings-dependent-reset-history.spec.ts --maxWorkers=1   # 6/6
npx jest src/modules/change-log/change-log-causation-read.spec.ts --maxWorkers=1        # 3/3
npx eslint src/modules/settings src/modules/change-log src/cli
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run test:integration-harness
cd frontend && npx tsc -b && npx eslint . && npx prettier --check . && npm run i18n:check
```
