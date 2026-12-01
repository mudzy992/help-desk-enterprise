# W2.64 — `BA-organizational-units-09`: identičan PATCH ne piše update ni audit

**Datum:** 2026-12-03
**Nalaz:** [`BA-organizational-units-09`](../audits/05-organizational-units.md#ba-organizational-units-09--no-op-audit-šum) (P3, `organizational-units`)
**Veze:** [`W2.62`](404-w262-ba-groups-10-no-op-patch.md) (`BA-groups-10`, isti obrazac u susjednom modulu), [`W2.63`](405-w263-ba-organizational-units-08-operative-bounds.md) (`BA-organizational-units-08`, granice istog write puta), [`W2.59`](401-w259-ba-organizational-units-03-hierarchy-serialization.md) (`-03`, snapshot i lock)

## 1. Nalaz

Audit: *update uvijek izvršava root `update` i piše `organizationalUnit.updated`, čak i kada je `changedFields` prazan; metadata tada sadrži prazne before/after objekte. Acceptance: identičan PATCH ne mijenja `updatedAt`, ne piše change audit i ne invalidira katalog.*

`changedFields` je postojao i bio tačan — ali se računao **poslije** svega skupog i ništa nije zavisilo od njega. Posljedice identičnog PATCH-a prije paketa:

| Nuspojava | Efekat |
| --- | --- |
| `organizationalUnit.update` | `@updatedAt` pomjeri `updatedAt`, iako sadržaj stoji |
| `organizationalUnit.updated` audit | red sa `before: {}` i `after: {}` — šum u lancu i u izvještajima |
| `bumpOrganizationalUnitCatalogRevision` | sve ostale instance odbace scope snapshot za promjenu koje nema |
| tree-wide advisory lock + transakcija | prazan write se serialize protiv svih ostalih pisaca hijerarhije |
| rewrite potomaka | čitanje cijelog podstabla da bi se prepisalo istim vrijednostima |

## 2. Korekcija

Odluka „da li ovaj zahtjev nešto piše" preseljena je na mjesto gdje su sve vrijednosti već izračunate — odmah poslije `buildOrganizationalUnitPath`, a **prije** provjera dostupnosti identiteta, prije čitanja potomaka i prije transakcije:

```ts
if (changedFields.length === 0) {
  return getOrganizationalUnit(prisma, organizationalUnitId);
}
```

Rani izlaz vraća **isti** `OrganizationalUnitDetailResponse` koji bi vratio i poslije writea (200 + trenutna jedinica), pa se wire ugovor ne mijenja. Ništa prije njega ne piše: jedine nuspojave do te tačke su čitanja.

Semantika ostaje „poređenje pohranjenih vrijednosti": ime se normalizuje prije poređenja, pa je `"  Root  "` no-op, a `company`/`department`/`type`/`parentId` se porede kao dio istog `nextUnit` objekta. Validacija (`INVALID_NAME`, `CIRCULAR_HIERARCHY`, `DUPLICATE_*`) i `NOT_FOUND` ostaju **ispred** odluke — nepostojeća jedinica je 404, ne „nema promjene", a nevažeći roditelj je 400.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `update-organizational-unit.noop.spec.ts` (nov) | **5** — identično tijelo: bez `update`, bez transakcije, bez locka, bez audita, revizija kataloga ostaje 0, `updatedAt` isti, odgovor je detalj; prazno tijelo je no-op; `"  Root  "` je no-op; promjena imena ide punim putem (update, lock, transakcija, jedan `organizational_unit.updated` audit sa `before.name`/`after.name`, revizija 1, novi `ouPath`); `company` je promjena i kad ime stoji |
| `organizational-unit-update-noop.integration.spec.ts` (nov, real Postgres) | **2** — `updatedAt` u bazi se **ne pomjera**, nula audit redova i revizija kataloga nepromijenjena za identičan PATCH; stvarna izmjena piše tačno jedan red i bumpuje reviziju za 1 |
| `jest organizational-units` | **150** prolazi (12 preskočeno) |
| `jest organizational-units\|authorization\|directory-sync` | **480** prolazi (16 preskočeno) |
| `tsc --noEmit`, `eslint` | zeleno |

Integracioni spec se lokalno preskače (nema baze) — dokaz je CI.

## 4. Granica

- **Nema novog markerа za realtime**: `OrganizationalUnitsController` nije dekorisan `@AdminConfigDomains`, pa OU izmjene nikad nisu ni objavljivale `admin.config.updated`. Ono što je zaista nestalo su audit red, reverzija kataloga i bump principal fence — sve troje je posljedica writea, a writea više nema.
- **Detalj se čita jednom za odgovor** (`getOrganizationalUnit` unutar ranog izlaza). Prvi read u funkciji je `loadOrganizationalUnit` (red), drugi je detalj (djeca, preview korisnika, `userCount`); no-op ne radi treći read i ne radi nijedan write. Svoditi to na jedan read značilo bi mijenjati shape detalja, što ovaj nalaz ne traži.
- **`BA-organizational-units-08` i `-09` su oba zatvorena** time; red „Organizacione jedinice" nema više otvorenih nalaza. Sljedeći paket po planu je **`W2.65`** `BA-security-10`.
