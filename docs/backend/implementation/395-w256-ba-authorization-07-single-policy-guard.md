# W2.56 — `BA-authorization-07`: jedna policy odluka, jedan potpun audit zapis

**Datum:** 2026-12-01
**Nalaz:** [`BA-authorization-07`](../audits/02-authorization.md#ba-authorization-07--redundantni-guardovi-i-audit-detalj) (P3)
**Modul:** `backend/src/modules/authorization`, `backend/src/modules/reports`, `backend/src/modules/sla`
**Veze:** [`W2.55`/394](394-w255-ba-authorization-06-policy-token-catalog.md) (isti sloj politike), `BA-authorization-08` (`W2.57`, otvoren)

## 1. Nalaz

`reports` i `sla/compliance` su montirali **oba** guarda:

```ts
@UseGuards(SessionAuthenticationGuard, RoleGuard, OuAccessGuard)
```

Oba ulaze u `authorizeHttpExecution`, dakle **istu odluku izvršavaju dva puta** — dva poziva evaluatora, dva
scope resolution koraka, dvostruki trošak na svakom requestu. Treći efekat je suptilniji i zato opasniji:
SuperAdmin bypass audit se deduplikuje **po requestu** (`superAdminBypassAuditByRequest: WeakMap`), pa se
zapisuje **samo prva evaluacija**. Dok oba guarda nose iste zahtjeve to je nevidljivo; u trenutku kada se
zahtjevi raziđu (refaktor, novi dekorator na handleru, promjena defaulta), request bi bio **odlučen jednom
politikom, a auditiran drugom**.

## 2. Mjerenje prije izmjene

| Činjenica | Vrijednost |
| --- | --- |
| Controllera sa **oba** guarda | **2** — `reports.controller.ts`, `sla-compliance.controller.ts` |
| Ruta pogođenih time | **21** (`/reports/*` 9, `/reports/trends` 1, `/sla/compliance` 1, ostalo handleri istih klasa) |
| Controllera sa samo `OuAccessGuard` | `audit-log` (2), `organizational-units` (7+), `policy-packs` — njih izmjena ne dira |
| Deklarisan OU scope | oba controllera na nivou klase: `@RequireOrganizationalUnitScope({ field: 'organizationalUnitId' })` |

Ključna činjenica za korekciju: `readAuthorizationRequirements` pretvara **dekorator** u
`requireOrganizationalUnitScope: true` nezavisno od toga koji je guard pozvao. Znači `RoleGuard` sam po sebi
već traži OU scope na ovim rutama — `OuAccessGuard` nije dodavao politiku, samo drugi prolaz kroz istu.

## 3. Korekcija

`@UseGuards(SessionAuthenticationGuard, RoleGuard)` u oba controllera; `OuAccessGuard` je uklonjen iz njih, a
klasni `@RequireOrganizationalUnitScope` **ostaje**. Guard kao takav ne nestaje iz sistema (koristi ga 10
drugih controllera), ali **stackovanje dva policy guarda više nije dozvoljeno** — i to je sada mašinski
provjereno, ne dogovor.

Zašto uklanjanje, a ne spajanje u jedan „pametniji" guard: `OuAccessGuard` i `RoleGuard` se razlikuju u jednoj
stvari — da li OU scope postoji kada ga ruta **ne** deklariše. Spajanje bi tu razliku pretvorilo u `if` unutar
guardа i zadržalo mogućnost da jedna ruta dobije scope po defaultu, a da to niko nije deklarisao. Ovako je
pravilo jedno: **politika dolazi iz metapodataka rute**, a guard je samo izvršilac.

## 4. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `single-policy-guard.spec.ts` (novi) | **5** — statičko pravilo nad svim `*.controller.ts` (nijedan ne stackuje `RoleGuard` + `OuAccessGuard`), metadata oba controllera, OU scope preživljava uklanjanje, jedan audit zapis sa punim scopeom, deny bez scopea |
| `authorization` + `reports` + `sla` + `audit-log` + `organizational-units` + `policy-packs` | **167 suite / 896 testa** (14 suiteova preskočeno — real-DB integracija) |
| `docs/backend/backend-wiring-manifest.json` | regenerisan: `policyProof` za 21 rutu gubi `OuAccessGuard`; broj ruta **nepromijenjen** (637) |
| `npm run build` / `npm run lint` | ✓ / **0** grešaka (6 postojećih `no-explicit-any` upozorenja) |
| `npm run wiring:check` | ✓ 99 controllera, **637** ruta |
| `node scripts/check-route-test-coverage.mjs` | ✓ **142/350** — bez pomaka |

Test „jedan audit zapis" nije samo brojanje poziva: tvrdi i **sadržaj** zapisa (`organizationalUnitId: 'ou-77'`
iz queryja, role i permisije sa klase, route i metoda). Time je acceptance iz nalaza („jedna odluka i jedan
kompletan audit zapis po requestu") provjeren, a ne opisan.

## 5. Granica — šta ovo ne tvrdi

- **`WeakMap` dedupe ostaje.** Nije uklonjen jer je odbrana za budućnost: ako neko ipak montira dva guarda,
  audit se neće udvostručiti. Ali dedupe **ne** čini stackovanje ispravnim — zato je statičko pravilo strože od
  njega.
- **Statičko pravilo čita izvorni tekst** (`@UseGuards(...)` regex). Controller koji uveze guard pod aliasom
  (`import { RoleGuard as PolicyGuard }`) ne bi bio prepoznat; za dva stvarna controllera to pokriva metadata
  test, a za ostatak `wiring:manifest` (guard imena po ruti). Regresija kroz alias je moguća, ali zahtijeva
  namjeran refaktor — i tada `policyProof` u manifestu mijenja ime, što se vidi u diffu.
- **`resourceType`/`resourceId` u auditu** se izvode iz imena parametra (`*Id`). `packSlug` zato ostaje `null`,
  što je tačno (audit ne nagađa), ali znači da audit za te rute nema identifikator resursa — to nije ovaj
  nalaz i nije mijenjano.
- **`OuAccessGuard` i dalje postoji** i koristi se tamo gdje je jedini guard (audit-log, OU, policy-packs).
  Nalaz je bio o **dupliranju**, ne o klasi.

## 6. Reference

- Nalaz: [`02-authorization.md` §10](../audits/02-authorization.md#ba-authorization-07--redundantni-guardovi-i-audit-detalj)
- Prethodni paket istog sloja: [`394`](394-w255-ba-authorization-06-policy-token-catalog.md)
- Kod: `backend/src/modules/authorization/{role.guard,ou-access.guard,authorize-http-execution,read-authorization-requirements}.ts`
- Dokaz: `backend/src/modules/authorization/single-policy-guard.spec.ts`, `docs/backend/backend-wiring-manifest.json`
