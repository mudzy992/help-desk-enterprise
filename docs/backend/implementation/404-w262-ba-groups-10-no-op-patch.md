# W2.62 — `BA-groups-10`: identičan PATCH ne piše ništa

**Datum:** 2026-12-03
**Nalaz:** [`BA-groups-10`](../audits/06-groups.md#ba-groups-10--no-op-update-izvršava-write) (P3, `groups`)
**Veze:** [`W2.61` — paginirana lista](403-w261-ba-groups-09-group-list-pagination.md) (`BA-groups-09`, prethodni paket), [`W2.40` — flag lifecycle](379-w240-group-flag-lifecycle.md) (`BA-groups-05`, isti update put)

## 1. Nalaz i šta je tačno izmjereno

Audit: *`changedFields` kontroliše samo audit, ali transaction uvijek radi `group.update`, pa se `updatedAt` mijenja i detalj ponovo učitava.*

Izmjereno u `update-group.ts` prije paketa, red po red:

| Korak | Ponашање prije | Da li je bilo pogrešno |
| --- | --- | --- |
| `changedFields` | računat iz normalizovanog `name` i tri flaga | ispravno |
| audit (`recordGroupChange`) | pisan **samo** kad `changedFields.length > 0` | **ispravno prije paketa** — audit nije bio problem |
| `prisma.$transaction` | otvaran uvijek, čak i za identično tijelo | problem |
| `client.group.update` | izvršavan uvijek → `@updatedAt` pomjeri `updatedAt` | problem |
| `loadGroupRecord` poslije transakcije | ponovni read detalja | problem (drugi read za odgovor koji je već poznat) |
| `GroupsService.update` → `publishScope` | objavljivao `groups` scope svaki put | problem |
| `AdminConfigChangeInterceptor` | objavljivao `admin.config.updated` poslije **svake** uspješne mutacije dekorisanog kontrolera | problem |

Zato acceptance ima tri tvrdnje, a paket ih rješava na tri mjesta — i jedna od njih (audit) je već bila tačna. To pišem eksplicitno da se ne pripiše ovom paketu.

## 2. Korekcija

### 2.1 Rani izlaz u `updateGroup`

`updateGroup` sada vraća `UpdateGroupOutcome { row, changed }`. Ako je normalizovano tijelo jednako pohranjenom redu (`changedFields.length === 0`), funkcija vraća **već pročitan** zapis i ne otvara transakciju: nema `group.update`, nema `updatedAt` bumpa, nema drugog reada.

Poređenje ide na **pohranjenu reprezentaciju**, ne na sirove bajtove: `"  IT Support  "` se normalizuje prije poređenja, pa je to no-op. Validacija ide **prije** te odluke — prazno ime je i dalje `INVALID_NAME` (400), a ne „nema promjene".

### 2.2 Servis objavljuje samo ono što je upisao

`GroupsService.update` zove `publishScope` samo kad je `changed === true`. Grupa se nije pomjerila, pa admin ekrani i socket pretplatnici nemaju šta ponovo čitati.

### 2.3 `admin.config.updated` samo za stvaran upis

Intereceptor je bio „tačan po defaultu" (uspješna mutacija ⇒ događaj), ali no-op PATCH nije mutacija. Rješenje je marker na **zahtjevu** koji handler već drži:

- `common/admin-realtime/admin-config-request-outcome.ts` — `markAdminConfigRequestUnchanged(request, domains?)` / `isAdminConfigRequestUnchanged(request, domain)`;
- `AdminConfigChangeInterceptor` filtrira domene prije objave (prazan set = „ništa nije upisano"), pa multi-domain ruta može reći „ovaj dio nije pisan";
- `GroupsController.update` postavlja marker kad servis vrati `changed: false`.

Marker je procesno-lokalan i po zahtjevu: **wire ugovor se ne mijenja** — klijent i dalje dobija trenutno stanje grupe, bez polja „changed". To je namjerno: acceptance traži da se ništa ne upiše, ne da se promijeni API.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `update-group-noop.spec.ts` (nov) | **7** — identično tijelo: bez `$transaction`, bez `group.update`, bez audita, `updatedAt` isti, samo **jedan** read; djelimično tijelo koje odgovara stanju = no-op; whitespace se normalizuje pa nije promjena; prazno ime i dalje `INVALID_NAME`; stvarna promjena → `changed: true` + tačno jedan audit sa `before/after`; flag promjena ostaje na write putu; nepostojeća grupa je `NOT_FOUND`, ne „nema promjene" |
| `groups.service.spec.ts` | +1 (i jedna dopunjena): no-op ne objavljuje scope i ne piše audit; stvarna promjena objavljuje i piše |
| `admin-config-realtime.spec.ts` | +3: marker gasi objavu, marker po domenu preskače samo taj domen, nemarkiran zahtjev objavljuje kao prije |
| `groups.controller.update-noop.spec.ts` (nov) | **3** — kontroler postavlja marker kad servis vrati `changed: false`, ne postavlja ga kad je pisano, i nikad ne markira drugi domen |
| `group-update-noop.integration.spec.ts` (nov, real Postgres; registrovan u `run-isolated-integration.mjs`) | **3** — `updatedAt` u bazi se **ne pomjera** i nula audit redova za identičan PATCH; stvarna promjena pomjera `updatedAt` i piše tačno jedan red; drugi identičan PATCH poslije stvarne promjene je opet no-op |
| `jest groups\|admin-realtime` | **171** prolazi (27 preskočeno) |
| `nest build`, `eslint`, `tsc --noEmit` | zeleno (osim dvije postojeće `TS2835` greške koje nisu iz ovog paketa) |

Integracioni spec se lokalno preskače (nema baze) — dokaz je CI. „Ne emituje događaj" je lanac od tri dokaza: kontroler markira (spec), interceptor preskače (spec), a integracija dokazuje da upisa nije ni bilo.

## 4. Granica

- **Marker koristi samo `PATCH /groups/:id`.** Ostali dekorisani kontroleri i dalje objavljuju `admin.config.updated` poslije svake uspješne mutacije — to je njihov default i nije ovaj nalaz. Ako se pokaže isti no-op obrazac drugdje (npr. `PATCH /services/:id` sa identičnim tijelom), to je zaseban nalaz sa istim mehanizmom na raspolaganju.
- **Wire ugovor nepromijenjen:** nema polja `changed` u odgovoru. Klijent koji želi znati da ništa nije pisano mora porediti `updatedAt` — ili će to postati eksplicitno polje u nekom drugom paketu ako UI to zatraži.
- **`BA-groups-10` je posljednji P3 nalaz reda „Grupe".** Nakon ovog paketa red ima samo zatvorene nalaze; sljedeći po planu je `W2.63` `BA-organizational-units-08`.
- Nema migracije i nema frontend izmjene: manje događaja znači i manje osvježavanja, ne nov ekran.

## 5. Reference

- Kod: `backend/src/modules/groups/update-group.ts`, `groups.service.ts`, `groups.controller.ts`, `groups.types.ts`, `backend/src/common/admin-realtime/admin-config-request-outcome.ts`, `backend/src/common/admin-realtime/admin-config-change.interceptor.ts`
- Testovi: `update-group-noop.spec.ts`, `groups.service.spec.ts`, `admin-config-realtime.spec.ts`, `groups.controller.update-noop.spec.ts`, `group-update-noop.integration.spec.ts`
