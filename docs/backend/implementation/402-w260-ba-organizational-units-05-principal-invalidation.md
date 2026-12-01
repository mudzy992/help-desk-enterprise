# W2.60 — `BA-organizational-units-05`: invalidacija principala se commit-uje sa upisom

**Datum:** 2026-12-01
**Nalaz:** [`BA-organizational-units-05`](../audits/05-organizational-units.md#ba-organizational-units-05--principal-invalidacija-nije-pouzdana) (P2, `organizational-units`)
**Veze:** [`W2.32` — role holder fence + outbox](../../backend/implementation/) (`BA-rbac-05`), [`W2.43` — group membership invalidation](../../backend/src/modules/groups/group-membership-invalidation.ts) (`BA-groups-08`), [`W2.25`/`W2.11` — `authzVersion` i revizija kataloga](../audits/05-organizational-units.md#ba-organizational-units-02--cross-instance-stale-oupath-cache), [`BA-directory-sync-14`](../audits/35-directory-sync.md) (otvorena rupa iste klase izvan ovog paketa)

## 1. Nalaz i šta je izmjereno u kodu

Audit: *invalidator u servisu je `@Optional`; mapping i delete ga zovu poslije commita u `try/catch` koji guta grešku. Nema retry/outboxa.*

Izmjereno u `organizational-units.service.ts` prije ovog paketa:

| Put | Fence (`User.authzVersion`) | Obavijest | Šta je falilo |
| --- | --- | --- | --- |
| `assignUser` (mapping) | nije postojao u transakciji — `invalidateUsers` ga je bumpovao **poslije** commita | `@Optional` invalidator, `try/catch` | kvar bumpa = stari home-OU/scope efektivan do TTL-a (60 s) |
| `delete` (kaskada rola) | isto: bump poslije commita | isto | opozvani grant ostaje efektivan do TTL-a |
| `update` (rename/reparent) | isto (`invalidateUsers(affectedUserIds)`) | isto | novi `ouPath` u grantovima koji se odlučuju na `ouPath` |
| manual katalog delete (materializovana OU) | isto | isto | treći ulaz u isti delete |

Sa isključenim/nemontiranim invalidatorom (`@Optional`) nije bilo **ničega** — ni bumpa, ni poruke, ni traga da je obavijest ostala dužna.

## 2. Korekcija

### 2.1 Fence je dio upisa

`User.authzVersion` se sada bumpuje **u transakciji** koja mijenja stanje:

| Put | Gdje se bumpuje | Kako |
| --- | --- | --- |
| mapping (`assign-user-organizational-unit.ts`) | isti `UPDATE User` koji mijenja `organizationalUnitId` (`authzVersion: { increment: 1 }`) | samo kad se OU zaista mijenja |
| delete (`delete-organizational-unit.ts`) | `bumpOrganizationalUnitPrincipalVersions(transaction, holders)` prije brisanja | svi distinct nosioci rola koje kaskada uklanja |
| update/rename (`update-organizational-unit.ts`) | isto, unutar W2.59 transakcije i njenog locka | nosioci rola u prepisanoj podgrani |
| manual katalog delete | isti delete kroz `deleteOrganizationalUnitInTransaction` | isto |

Zato loader **na svakom pogotku** keša poredi verziju payloada sa kolonom (`matchesDurableAuthority`) — stari payload postaje nedostupan čim transakcija commit-uje, bez Redisa, bez invalidatora i bez ijednog retryja.

### 2.2 Obavijest je red u outboxu

`organizational-unit-principal-invalidation.ts` (namespace `authz.organizational-unit`, ključ `user:<id>`):
`bumpOrganizationalUnitPrincipalVersions` vraća commitovane verzije, a `scheduleOrganizationalUnitPrincipalInvalidation` u **istoj transakciji** upisuje po jednu `cache.invalidate.authz.organizational-unit` poruku sa revizijom koju je upis commitovao.

`OrganizationalUnitPrincipalInvalidationDispatcher` je **obavezan provider** `OrganizationalUnitsModule`-a i dostavlja poruke kroz `CacheInvalidationService.dispatchOne`:

- verziju čita iz baze u trenutku dostave (payload je samo audit kontekst);
- `publishCommittedUserInvalidation` **baca** kad Redis ne može primiti tombstone → outbox drži retry/backoff, a na kraju `DEAD_LETTER` koji operator vidi;
- ključ koji ne razumije ide odmah u dead-letter (nema smisla retryjati);
- korisnik koji je u međuvremenu obrisan se preskače.

### 2.3 Servis samo objavljuje, nikad ne bumpuje

`invalidateUsers` (bump + publish, u `try/catch`) zamijenjen je sa `publishPrincipals(committed)` — objavljuje **već commitovane** verzije kroz `notifyUserChanged`. Drugi bump bi proširio prozor koji je commit zatvorio. Ako objava padne, upis ostaje uspješan (ispravno: transakcija je već commitovana), a dostavu preuzima dispatcher.

`@Optional` na servisu je zadržan da unit-konstrukcije ostanu male, ali više ne odlučuje o sigurnosti: fence je u transakciji bez obzira na sve, a produkcijski modul uvijek ima dispatcher.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `organizational-unit-principal-invalidation.spec.ts` (nov) | **6** — ključ/namespace, bump u klijentu pozivaoca sa commitovanim verzijama, jedna poruka po korisniku sa tom revizijom, floor revizije, rad bez outboxa (fence i dalje postoji), prazna lista |
| `organizational-unit-principal-invalidation.dispatcher.spec.ts` (nov) | **5** — verzija iz baze u trenutku dostave, `throw` kad Redis odbije (retry), preskok obrisanog korisnika, dead-letter nečitljivog ključa, `idle` |
| `organizational-unit-principal-invalidation.integration.spec.ts` (nov, real Postgres; u `run-isolated-integration.mjs`) | **5** — fence + poruka commitovani sa mappingom; no-op mapping ne piše ništa; delete fence-uje nosioce rola koje kaskada uklanja; neuspješna dostava ostaje retryable pa dead-letter; **keširani kontekst starog OU-a se ne servira** nakon mappinga (loader vrati `homeOrganizationalUnitId` iz commitovanog stanja, iako u kešu stoji stari payload) |
| `organizational-units.service.spec.ts` | +2 izmijenjena: publish commitovanih verzija (`notifyUserChanged`), bump vidljiv na redu (`authzVersion === 2`) |
| `organizational-units.service-delete.spec.ts` | publish commitovanih verzija kroz hook; neuspjeh objave ne obara commitovani delete |
| `delete-organizational-unit.spec.ts` | `committedPrincipals` u ishodu + `updateMany` poziv sa `id.in` |
| `jest organizational-units\|directory-sync` | **261** prolazi (10 integracionih preskočeno lokalno) |
| `jest install\|policy-packs\|users\|rbac\|groups\|principal-context\|authorization` | **954** prolazi (48 preskočeno) |
| `nest build`, `eslint`, `tsc --noEmit`, `node --test scripts/*.test.mjs` | zeleno (osim dvije postojeće `TS2835` greške koje nisu iz ovog paketa) |

Integracioni specovi se lokalno preskaču (nema baze), pa je **njihov dokaz CI** — ne moja tvrdnja.

## 4. Granica

- **`BA-directory-sync-14` ostaje otvoren i nije ga ovaj paket dotakao.** `materialize-directory-read.ts`, `apply-directory-sync-plan.ts`, `directory-sync.service.ts` i `directory-full-sync.service.ts` i dalje zovu `invalidateUsers` **poslije** commita, kroz isti `@Optional` invalidator (`hooks.invalidateUsers`) — ista klasa problema, drugi vlasnik i drugi nalaz. Ovaj paket pokriva control plane OJ-a (mapping, delete, rename, manual katalog delete), ne LDAPS materijalizaciju.
- **Socket obavijest** je u `publishCommittedUserInvalidation` dijelu istog promise-a: neuspjeh Pub/Sub-a obara dostavu i ide u retry; 15-sekundni durable socket lease ostaje fallback za instance koje poruku ne prime.
- **`authzVersion` je per-korisnik, ne per-OU.** Scope keš u procesu (`scope-catalog-cache`) se i dalje čisti revizijom kataloga (W2.11) — to nije ovaj paket i nije promijenjeno.
- **Bez migracije** — koristi se postojeća kolona i postojeći outbox.
- **Nema novog koda greške ni ekrana:** nalaz je sigurnosna invarijanta („stari grant ne smije ostati efektivan"), ne stanje koje korisnik vidi; dokaz su specovi i outbox red koji operator može vidjeti kroz postojeći outbox/dead-letter pregled. To je namjerno, ne propust.

## 5. Reference

- Kod: `backend/src/modules/organizational-units/organizational-unit-principal-invalidation.ts`, `organizational-unit-principal-invalidation.dispatcher.ts`, `assign-user-organizational-unit.ts`, `delete-organizational-unit.ts`, `update-organizational-unit.ts`, `organizational-units.service.ts`, `organizational-units.module.ts`, `backend/src/modules/directory-sync/manual-directory-catalog.service.ts`
- Fence u loaderu: `backend/src/common/principal-context/principal-context.loader.ts` (`matchesDurableAuthority`)
- Testovi: `organizational-unit-principal-invalidation.spec.ts`, `organizational-unit-principal-invalidation.dispatcher.spec.ts`, `organizational-unit-principal-invalidation.integration.spec.ts`
- Plan: [`EXECUTION-PLAN-REMAINING.md` — napomena uz `W2.60`](../EXECUTION-PLAN-REMAINING.md)
