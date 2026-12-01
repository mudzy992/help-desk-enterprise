# W3.12 — `BA-privacy-01`: legal hold se piše `privacy.manage`, ne `privacy.view`

**Datum:** 2026-12-03
**Nalaz:** [`BA-privacy-01`](../audits/11-privacy.md#ba-privacy-01--legal-hold-write-koristi-privacyview) (P1, `privacy`)
**Veze:** [`W3.13`](../audits/11-privacy.md) (`BA-privacy-02`, anonimizacija), [`W2.55`](394-w255-ba-authorization-06-policy-token-contract.md) (`BA-authorization-06`, katalog ključeva)

## 1. Nalaz

`PUT /privacy/legal-holds/:target/:id` i `DELETE` ista ruta tražili su ADMIN/SA i **`privacy.view`**. Legal hold nije čitanje: zadržava zapise preko retention roka, a ukidanje holda ih vraća u brisanje — oba smjera mijenjaju šta sistem smije obrisati. Read-only privacy administrator ih je zato mogao mijenjati.

Katalog permisija je sve vrijeme tvrdio suprotno:

```
privacy.manage — "Handle data subject requests, personal data exports, retention and legal holds (package 2.6)."
```

Dekoratori su bili jedino mjesto koje se s tim nije slagalo.

## 2. Korekcija

- `setLegalHold` (`PUT`) i `clearLegalHold` (`DELETE`) → **`privacy.manage`**. Rola ADMIN/SUPER_ADMIN ostaje, pa `privacy.manage` na custom roli nije dovoljan sam po sebi.
- `legalHolds` (`GET`) ostaje **`privacy.view`** — lista holdova nije tajna i read-only administrator je treba.
- **Bez novog ključa i bez migracije.** Audit je nudio `privacy.legalHoldManage`; pokazalo se da ugovor već postoji, a novi ključ bi tražio seed/migraciju matrica rola za isto ponašanje.
- Frontend: `privacy-page.tsx` je zaključavao panel na „je li admin" (`canOpenAdminArea`), pa bi read-only administrator dobio dugmad na koja server odgovara `403`. Sada je gate `canManage` (`privacy.manage`); panel već ima read-only režim (`canChange=false`).

**Posljedica za matricu rola:** podrazumijevani ADMIN **nema** `privacy.manage` (`default-role-permissions.spec.ts:65`), pa legal holdove od sada mijenja SUPER_ADMIN ili rola kojoj je `privacy.manage` izričito dodijeljen. To je namjeravan smjer nalaza — razdvajanje „vidi" od „mijenja" — i zato je promjena vidljiva u matriksu, a ne sakrivena.

## 3. Dokaz

`privacy-legal-hold.permissions.spec.ts` (novo, **6**):

1. `setLegalHold` i `clearLegalHold` — `readAuthorizationRequirements` nad **stvarnim** kontrolerom daje tačno `[privacy.manage]`, ne `privacy.view`, uz role `ADMIN`/`SUPER_ADMIN` (parametrizovano, 2 testa).
2. `legalHolds` — ostaje `[privacy.view]`.
3. Principal sa samo `privacy.view` → `decideAuthorizationAccess` vraća `allowed: false`, `NO_MATCHING_ASSIGNMENT` (guard odbija **prije** servisa, pa `LegalHoldService.set` nije ni pozvan); isti principal i dalje čita listu.
4. Principal sa `privacy.view` + `privacy.manage` → prolazi.
5. Opis u katalogu i dekoratori moraju pričati istu priču (tekst sadrži „legal holds").

Ostalo: `jest privacy` **154 passed / 28 skipped**, `wiring:check` **638 ruta** bez promjene, ESLint zelen; frontend `tsc` + `vitest src/pages src/components/privacy` **47** zeleno.

## 4. Granica

- **Step-up za `clear` nije u ovom paketu.** Audit ga predlaže kao dodatnu zaštitu („step-up za clear"); acceptance traži samo 403 za view-only i prolaz manage matrice. Step-up bi promijenio ugovor `DELETE` rute (tijelo bi tražilo TOTP/passkey potvrdu) i frontend dijalog — zaseban paket, ne tiho dodavanje polja.
- **E2E nepogođen:** `20-privacy.spec.ts` holdove postavlja i briše kao **SuperAdmin**, koji ima `privacy.manage` i bypass.
