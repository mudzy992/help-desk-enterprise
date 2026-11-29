# W2.39 — `BA-groups-04`: članstvo u grupi samo za račune koji ga mogu koristiti

- **Datum:** 2026-12-01
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-groups-04`
- **Pogođeni moduli:** `groups` (+ `users` read), frontend `groups` mapa grešaka
- **Migracije:** nema
- **Promjena javnog API ugovora:** nema uklonjenih polja; `POST /groups/:groupId/members/:userId` sada vraća
  **409 `USER_NOT_ELIGIBLE`** sa poljem `reason` (`inactive` | `directory_deactivated` | `anonymized`)

## 1. Nalaz

`addMember` je učitavao korisnika sa `select: { id: true }` — dakle nije ni gledao da li račun može da se
prijavi. Grupa nije kozmetika: ona nosi **dozvole** (autorizacija čita članstvo, CAB eligibility, KB scope,
obavještenja). Red u `group_member` za deaktiviran račun je zato **unaprijed plaćen grant**: prava se ne
aktiviraju sada, nego u trenutku reaktivacije — a reaktivaciju radi **direktorijska sinhronizacija**, bez ijedne
nove membership odluke i bez ijednog novog audita.

Tri stanja su bila jednako propuštena:

| Stanje | Kolona | Zašto je problem |
| --- | --- | --- |
| Ručno deaktiviran račun | `User.isActive = false` | administrator je namjerno ugasio pristup, a članstvo bi ga vratilo |
| Direktorijski deaktiviran | `User.directoryDeactivatedAt != null` | sync ga je ugasio jer je u AD onemogućen/izvan scopea; sljedeći sync ga **sam** vraća |
| Anonimizovan | `User.anonymizedAt != null` | nepovratno; članstvo bi visilo na pseudonimu bez vlasnika |

## 2. Odluka: odbijanje, ne „suspendovano članstvo“

Nalaz nudi dvije korekcije: odbiti ili držati članstvo `suspended` sa auditom i potvrdom pri reaktivaciji.
Izabrano je **odbijanje**, jer:

- „suspendovano“ traži novo stanje u `group_member`, migraciju i reviziju **svih** čitača članstva
  (autorizacija, notifikacije, KB scope, CAB eligibility) — rizik veći od nalaza;
- ishod je isti bez skrivenog stanja: nema reda ⇒ nema granta ⇒ reaktivacija ne „otključava“ ništa;
- acceptance nalaza je ispunjen doslovno: *„reaktivacija sama ne aktivira ranije odbijen grant“*.

Cijena je jedna rečenica u uputstvu: poslije reaktivacije članstvo se dodaje **ponovo**, kao nova odluka.

## 3. Korekcija (backend)

### 3.1 Jedno pravilo, dva mjesta

Novi `backend/src/modules/groups/group-member-eligibility.ts` je jedino mjesto koje odlučuje:

```ts
export function groupMemberIneligibilityReason(row): 'anonymized' | 'directory_deactivated' | 'inactive' | null
```

Redoslijed je namjeran: anonimizacija je nepovratna pa ima prednost, direktorijska deaktivacija je specifičnija
od ručnog `isActive` (operater vidi tačan uzrok). Funkcija je **fail-closed**: red bez eksplicitnog
`isActive: true` je nepodoban, pa test-double koji zaboravi lifecycle kolone pada umjesto da tiho preskoči kapiju.

### 3.2 Provjera prije transakcije — poruka bez upisa

`addGroupMember` sada čita `isActive`, `anonymizedAt` i `directoryDeactivatedAt` uz `id`. Ako račun nije
podoban, vraća se `GroupsError('USER_NOT_ELIGIBLE', …, { reason })` **prije** ijednog upisa: nema članstva, nema
audita, nema bumpa `authzVersion`-a.

### 3.3 Provjera unutar transakcije — TOCTOU

Pre-flight sam po sebi ne zatvara trku: korisnik može biti deaktiviran između čitanja i upisa. Zato `UPDATE`
koji već podiže `authzVersion` (W2.25) sada **vraća i lifecycle kolone**, a odluka se donosi na onome što je
stvarno upisano:

```ts
const updated = await transaction.user.update({
  where: { id: userId },
  data: { authzVersion: { increment: 1 } },
  select: { authzVersion: true, isActive: true, anonymizedAt: true, directoryDeactivatedAt: true },
});
if (groupMemberIneligibilityReason(updated) !== null) throw new GroupsError('USER_NOT_ELIGIBLE', …);
```

`UPDATE` na `User` redu je istovremeno i brava: deaktivacija i dodavanje u grupu diraju isti red, pa ih
PostgreSQL serijalizuje. `throw` unutar `$transaction` poništava **i** `groupMember.create`, **i** audit zapis,
**i** bump verzije — nema djelimičnog stanja.

### 3.4 Error kod i mapa

`USER_NOT_ELIGIBLE` je dodat u `GroupsErrorCode`, u `conflictCodes` (⇒ **409**) i u `messages`. `details` se u
`mapGroupsError` ih šalje u `details`, pa `reason` stiže kao `details.reason` — klijent razlikuje tri stanja bez
parsiranja rečenice.

> **Ispravka (W2.41).** Prva verzija je `details` rasprostirala na **vrh** tijela greške. Unit testovi čitaju
> `getResponse()`, pa su vidjeli `reason`, ali `formatErrorResponse` na žici propušta samo
> `{ code, message, details, requestId }` — pa je klijent dobijao `code` bez razloga. Uhvatio ga je E2E spec 38;
> sada je oblik `details.reason` i to tvrdi `map-groups-error.spec.ts`.

## 4. Korekcija (frontend)

`frontend/src/lib/groups/map-groups-error.ts` dobija `USER_NOT_ELIGIBLE → groups.errorMemberIneligible`
(bs/en). Bez toga bi 409 pao na generičku mapu statusa i rekao *„grupa ima zavisnosti“* — aktivno obmanjujuće
za radnju koja nema veze sa brisanjem. Poruke:

- bs: „Neaktivan, direktorijski deaktiviran ili anonimizovan račun ne može biti član grupe.“
- en: „An inactive, directory-deactivated or anonymized account cannot join a group.“

Ekran za dodavanje člana ne filtrira kandidate: projekcija `GET /organizational-units/:id` ne nosi `isActive`, a
dodavanje te kolone u tu projekciju je vlastiti ugovor (i keš) — zato server odbija, a UI prikazuje preveden
razlog. To je svjesno manji zahvat od promjene projekcije.

## 5. Acceptance (provjereno)

| Zahtjev iz nalaza | Dokaz |
| --- | --- |
| Neaktivan račun ne dobija članstvo | `group-member-eligibility.spec.ts` — „refuses an inactive account before opening a transaction“ (nema `$transaction`, nema `create`) |
| Direktorijski deaktiviran račun se odbija i imenuje uzrok | isti spek, `reason: 'directory_deactivated'` |
| Anonimizovan račun se odbija | isti spek, `reason: 'anonymized'` |
| Reaktivacija sama ne aktivira ranije odbijen grant | isti spek — „does not let reactivation resurrect a rejected grant“ (drugi pokušaj je nov upis, ne stari red) |
| Deaktivacija **između** čitanja i upisa ne ostavlja članstvo | isti spek — „rolls back the membership when the account was deactivated after the pre-flight read“ (transakcija odbijena, `committed = 0`) |
| Nepostojeći korisnik ostaje 404, ne 409 | isti spek — „still reports a missing user as not found“ |
| UI kaže tačan razlog, ne „ima zavisnosti“ | `map-groups-error.spec.ts` (4) + bs/en ključevi |
| Kroz stvarni HTTP ugovor | `e2e/tests/38-users-groups-rbac.spec.ts` — 409 `USER_NOT_ELIGIBLE`/`inactive`, pa reaktivacija, pa **odsustvo** člana, pa uspješno dodavanje |

## 6. Šta ovaj paket ne tvrdi

- **Ne gasi postojeće članstvo** kada se račun deaktivira. Taj put je već pokriven: deaktivacija podiže
  `authzVersion` i revokuje sesije (`BA-users-03`, W2.22), pa članstvo prestaje važiti odmah, ali red ostaje —
  što je namjerno, jer reaktivacija vraća ranije odobren pristup. Ovaj nalaz je o **novim** grantima.
- **Ne mijenja direktorijsku sinhronizaciju**: sync i dalje može deaktivirati/aktivirati račun; ono što se mijenja
  je da članstvo ne može biti dodijeljeno računu koji u tom trenutku ne može da se prijavi.
- **Ne uvodi politiku po roli ni po OU**: pravilo je lifecycle, ne autorizacija.
- Ne dira `BA-groups-05` – `-10`.

## 7. Dokazi lokalno

- Backend `groups` **12 suite / 67 testa** (novi `group-member-eligibility.spec.ts` **11**), `groups|users|
  authorization|audit-log` **90 suite / 419 testova** zeleno.
- Frontend `src/lib/groups` **4 fajla / 11 testova** (novi `map-groups-error.spec.ts` **4**), `i18n:check` OK —
  **4.755** statičkih ključeva i **90** dinamičkih prefiksa u oba jezika.
- Guardovi: `check-audit-policy-mocks` OK, `check-route-test-coverage` **142/350** (baseline **208**),
  `check-api-error-i18n` OK, `check-backend-findings` **698/698** (zatvoreno **367** / otvoreno **331**),
  `e2e-spec-selection` + `ci-change-scope` **23/23**.
- `route-test-coverage.baseline.json` je **smanjen 213 → 208**: nova E2E pokriva
  `POST /groups/:groupId/members/:userId` uspjehom, a detektor je preciziran (negativan signal se gleda samo
  **iza** poziva, pa `4xx` iz druge provjere u istom testu više ne briše uspješan poziv) — tri rute su time
  ispravno preklasifikovane.
