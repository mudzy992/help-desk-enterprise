# W2.58 — `BA-organizational-units-04`: DN case identitet se enforcea u bazi

**Datum:** 2026-12-01
**Nalaz:** [`BA-organizational-units-04`](../audits/05-organizational-units.md#ba-organizational-units-04--dn-case-identitet-zavisi-od-racea) (P2, `organizational-units`)
**Veze:** [`W2.37`/374](374-w237-ba-organizational-units-07-rfc4514.md) (RFC 4514 normalizacija DN-a), [`W2.36`/371](371-w236-ba-organizational-units-06-tree-shape.md) (isti modul), `BA-organizational-units-03` (W2.59 — novi uporedni ključ je preduslov, ne zamjena)

## 1. Nalaz i zašto precheck nije bio dovoljan

Audit: *precheck koristi Prisma `mode: insensitive`, ali šema ima običan case-sensitive `@unique`, a precheck je izvan write transakcije.*

Izmjereno u kodu:

| Sloj | Šta radi | Zašto nije dovoljno |
| --- | --- | --- |
| `assertOrganizationalUnitIdentityIsAvailable` | `findFirst` sa `distinguishedName: { equals, mode: 'insensitive' }` | čita **prije** transakcije; dva paralelna zahtjeva oba vide „slobodno" |
| `@unique` na `OrganizationalUnit.distinguishedName` | poredi tačne stringove | `OU=Sales,DC=local` i `ou=sales,dc=local` su različiti stringovi → oba prolaze |
| `normalizeDistinguishedName` | kanonizuje **tipove** atributa (OU/DC/CN/O) i escape oblike | vrijednosti ostaju kako su poslane — namjerno, jer `Sales` i `sales` su legitimno različita imena na različitim nivoima |

Posljedica: dva semantički ista directory identiteta, nedeterministički sync/link i konflikt pri kasnijoj normalizaciji.

## 2. Korekcija: ključ u bazi, ne u kodu

Migracija [`20271202180000_ou_distinguished_name_lower_unique`](../../../backend/prisma/migrations/20271202180000_ou_distinguished_name_lower_unique/migration.sql):

```sql
CREATE UNIQUE INDEX "OrganizationalUnit_distinguishedName_lower_key"
  ON "OrganizationalUnit" (lower("distinguishedName"));
```

**Zašto expression index, a ne nova kolona `distinguishedNameKey`:**

- indeks važi bez obzira na to kojim putem red nastaje — servis, `directory-sync` materializacija, CLI, seed — pa se ne može zaobići zaboravljenim upisom;
- `lower()` je **isti ključ** koji precheck već poredi, pa nema drugog izvora istine koji može odlutati;
- `ouPath` se ne dodaje odvojeno: izvodi se iz imena (`buildOrganizationalUnitPath`), pa je varijanta koja se razlikuje samo po velikim/malim slovima već blokirana kroz DN. To je pregledana odluka, ne propust.

**Kolizijski report.** Prije kreiranja indeksa migracija traži skupove redova koji se razlikuju samo po velikim/malim slovima i, ako ih nađe, **prekida se** sa imenima kanonskog DN-a i ID-jevima redova. Tiha normalizacija tuđih podataka nije posao migracije; produkcijski operator mora sam odlučiti koji red ostaje.

**Domenski ugovor.** Prisma prijavljuje ovu povredu kao `P2002`, ali `meta.target` stiže u više oblika (ime indeksa, lista kolona, ili jedan string). `throwIfUniqueConstraintViolated` sada čita sva tri oblika i mapira ih na postojeći `DUPLICATE_DISTINGUISHED_NAME` (409), umjesto da ovisi o obliku koji Prisma te večeri vrati.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `throw-if-unique-constraint-violated.spec.ts` (nov) | **7 testova** — ime indeksa, kolona, string-oblik, oba imena odjednom, neimenovan target, ne-P2002 |
| `organizational-unit-dn-case-identity.integration.spec.ts` (nov, real Postgres) | 3 testa: paralelni `OU=Sales` / `ou=sales` ostavlja **tačno jedan** red (drugi `P2002`); odbijena varijanta se mapira na `DUPLICATE_DISTINGUISHED_NAME`; precheck i dalje hvata varijantu prije upisa |
| `jest src/modules/organizational-units` | **20 suite / 112 testova** prolazi (integracija se lokalno preskače bez baze) |
| `database-runtime-contract.spec.ts` | 4/4 — sentinel `expectedSchemaMigration` podignut na novu migraciju |
| `npm run db:migration-policy:check` | ✓ 132 migracije, bez destruktivnog SQL-a (nema approval unosa) |
| `npm run db:validate` + `npm run build` | ✓ |

Integracijski spec je dodat u `backend/scripts/run-isolated-integration.mjs`, pa ga CI izvršava u svom prolazu (svaki spec dobija vlastitu bazu iz šablona).

## 4. Granica

- **Lokalno nije izvršen** — traži `PRIVACY_IT_DATABASE_URL`/Postgres kojeg u ovoj sesiji nema; dokaz je CI posao, ne moja tvrdnja.
- Migracija **ne normalizuje** postojeće DN-ove: ako u bazi postoje kolizije, ona pada sa reportom. To je namjerno, ali znači da uvođenje traži operatorovu odluku na stvarnim podacima.
- Indeks je case-insensitive nad **cijelim** DN-om, uključujući atribute i njihove vrijednosti; RFC 4514 razlikuje `OU` od `ou` samo u tipu atributa, a ovaj ključ je stroži od LDAP poređenja. Stroži je fail-closed: onemogućava zapis, ne dozvoljava duplikat.
- `BA-organizational-units-03` (W2.59) ostaje otvoren: ovaj ključ daje stabilan identitet za CAS, ali ne serijalizuje rewrite hijerarhije.

## 5. Reference

- Migracija: `backend/prisma/migrations/20271202180000_ou_distinguished_name_lower_unique/migration.sql`
- Kod: `backend/src/modules/organizational-units/throw-if-unique-constraint-violated.ts`
- Testovi: `throw-if-unique-constraint-violated.spec.ts`, `organizational-unit-dn-case-identity.integration.spec.ts`
- Sentinel: `backend/src/common/database/database-runtime-contract.ts`
- Plan: [`EXECUTION-PLAN-REMAINING.md` — napomena uz `W2.58`](../EXECUTION-PLAN-REMAINING.md)
