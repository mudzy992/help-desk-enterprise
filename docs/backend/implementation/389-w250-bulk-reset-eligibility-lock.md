# W2.50 — `BA-security-06`: bulk reset ponavlja uslov eligibility u transakciji

**Datum:** 2026-12-10 · **Nalaz:** `BA-security-06` (P2, `security`) · **Status:** zatvoreno · **Veličina:** M

## 1. Nalaz

Bulk password reset je radio u dvije faze, ali je između njih postojala praznina:

1. `listEligibleUsers()` je učitao kandidate (`isActive`, `isLocalOnly`, hash, bez direktorija, bez
   anonimizacije) i zatim **u memoriji** filtrirao redove sa `SUPER_ADMIN` rolom.
2. Za svaki target je `blockWithinTransaction` radio `updateMany` gdje je uslov bio samo
   `{ id, mustChangePassword: false }`, pa je poslije njega slijedio bezuslovni cutoff
   (`{ id }`) i opoziv sesija (`{ userId, revokedAt: null }`).

Račun koji je **između** liste i transakcije dobio `SUPER_ADMIN`, ušao u direktorij (Entra/AD),
deaktiviran ili anonimiziran i dalje je bio označen i njegove sesije opozvane — suprotno
dokumentovanoj politici da je SuperAdmin zaštićen od ovog reset-a. Uslov je bio zapisan dvaput
(jednom u upitu, jednom u memoriji), a treći put nije bio nigdje.

## 2. Korekcija

**Jedan uslov, tri mjesta** — `backend/src/modules/security/bulk-reset-eligibility.ts`:

```ts
export const bulkResetEligibleUserWhere: Prisma.UserWhereInput = {
  isActive: true, isLocalOnly: true, localPasswordHash: { not: null },
  entraObjectId: null, directoryObjectGuid: null, anonymizedAt: null,
  userRoles: { none: { role: { key: authorizationRoleKeys.superAdmin } } },
};
```

1. **Čitanje** — `listEligibleUsers` koristi taj fragment u `findMany`; filtriranje u memoriji je
   uklonjeno, pa SuperAdmin nije ni učitan u listu.
2. **Zaključavanje** — `lockUserForBulkReset` radi `SELECT "id" FROM "User" … FOR UPDATE` na početku
   transakcije. Grant role pri FK provjeri traži `FOR KEY SHARE` na istom redu, pa ne može proći
   između provjere i upisa: ili ga re-read vidi (i račun se preskače) ili čeka naš commit.
3. **Provjera i upis** — unutar transakcije, poslije lock-a, `findFirst` ponavlja **puni** uslov
   (uključujući role); `null` znači „račun je prestao biti eligible“ i transakcija ne piše ništa.
   Upisi nose skalarni dio istog uslova (`bulkResetEligibleScalarWhere`) — `UPDATE` tako sam
   odbija red koji je u međuvremenu deaktiviran, premješten ili anonimiziran, bez subqueryja nad
   target tabelom.

**Ishod je vidljiv, ne tih.** Račun koji je preskočen ulazi u novi brojač `skippedUsers` (W2.23
ugovor: nijedan target se ne gubi iz izvještaja). Preskok **nije** `PARTIAL`: ništa ne čeka ponovni
prolaz, pa run ostaje `COMPLETE`, a `skippedUsers > 0` kaže da je politika odradila posao. Allowlista
audit akcije `auth.admin_bulk_password_reset` je zato verzionisana na **v2** (`skippedUsers`).

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `bulk-password-reset.service.spec.ts` | **16** — novi test: target koji je postao SuperAdmin između liste i bloka se preskače (`skippedUsers: 1`, `status: COMPLETE`, nijedan upis za njega, nijedan `revokeAll`), a redoslijed je dokazan `invocationCallOrder` (**lock → re-read → upis**); postojeći testovi sada tvrde i da uslov eligibility **putuje sa upisom** i da SuperAdmin id nigdje ne stiže do baze |
| `bulk-password-reset.controller.spec.ts` | **3** — `202 PARTIAL` semantika nepromijenjena, novi brojač u tijelu |
| `bulk-password-reset.integration.spec.ts` (CI, Postgres) | nepromijenjeni scenariji; DB putanja sada izvršava `FOR UPDATE`, ponovni `findFirst` i `updateMany` sa uslovom |
| `security` modul | **14 suite / 112 testova** prolazi (2 integracione preskočene) |
| `audit-log` + `privacy` + `authentication` | **89 suite / 598 testova** prolazi (43 preskočena) |

## 4. Granica

- Zaključavanje je po targetu (jedan red), ne globalno: dva paralelna bulk reseta se i dalje
  izvršavaju, a svaki target ima determinističan ishod (flag je i dalje uslovan sa
  `mustChangePassword: false`, pa drugi prolaz prijavljuje `changedUsers` tačno).
- Sesije se opozivaju tek poslije ponovne provjere, u istoj transakciji; `revokeAll` (Redis
  akcelerator) ostaje poslije commita, kako W2.23 zahtijeva.
- `BA-security-07` (durable operation/retry manifest) ostaje otvoren — `W2.51`.
