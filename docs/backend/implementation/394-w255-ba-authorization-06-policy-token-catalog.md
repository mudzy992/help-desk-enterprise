# W2.55 — `BA-authorization-06`: policy token je iz kataloga, ne `string`

**Datum:** 2026-12-31 · **Nalaz:** `BA-authorization-06` (P3, `authorization`) · **Status:** zatvoreno · **Veličina:** S

## 1. Nalaz — i šta je od njega stvarno ostalo

`@RequirePermissions`, `@RequireAllPermissions`, `@RequireRoles` i `@AuditPermissions` primali su
`readonly string[]`, a evaluator je od tokena tražio samo **da nije prazan**. Posljedica je bila
asimetrična: typo (`ticket.reed`) zaključa svakog normalnog korisnika, a **SuperAdmin prolazi** kroz
bypass — pa grešku vidi samo onaj ko je ne može primijetiti kao grešku, jer njemu sve radi.

Izmjereno prije popravke, tri mjesta istog oblika:

- **dekoratori** — 255 call siteova, svi osim jednog već su koristili `permissionKeys.*`/`roleKeys.*`,
  ali tip to nije garantovao: `@RequireRoles(...staffRoles())` je prosljeđivao `string[]` i compiler je
  bio zadovoljan;
- **evaluator** — `hasInvalidRequirementTokens` provjerava samo `token.trim().length === 0`, a
  `if (context.isSuperAdmin)` stoji **iznad** petlje po assignmentima, pa nepoznat token nikad ne stigne
  do odluke koja bi ga odbila;
- **resource policy** (`evaluateResourcePolicy`, 5 call siteova) — isti oblik: prazan ključ je
  `INVALID_INPUT`, a nepoznat neprazan ključ za SuperAdmin vraća `SUPER_ADMIN_ALLOWED`.

Uz to, `PermissionCatalogEntry.key` je bio `string`, pa je RBAC matrica mogla imati red koji imenuje
permisiju koje nema.

## 2. Korekcija

### 2.1 Tipovi iz kataloga

`authorization.constants.ts` sada eksportuje:

```ts
export type PermissionKey = (typeof permissionKeys)[keyof typeof permissionKeys];
export type AuthorizationRoleKey = (typeof authorizationRoleKeys)[keyof typeof authorizationRoleKeys];
export const allAuthorizationRoleKeys: readonly AuthorizationRoleKey[];
```

Dekoratori primaju te tipove (`...permissionKeys: readonly PermissionKey[]`), pa je
`@RequirePermissions('ticket.reed')` **compile error**. Compiler je našao tačno jedan stvarni propust:
`staffRoles(): string[]` u `tickets-merge.controller.ts` (4 upotrebe) — sada
`readonly AuthorizationRoleKey[]`. Ostalih 251 call siteova je već bilo tačno.

### 2.2 Runtime katalog (`authorization-key-catalog.ts`)

Novi modul je jedini odgovor na „postoji li ovaj token": `Set`-ovi iz kataloga,
`isPermissionKey`/`isAuthorizationRoleKey`, `unknownPermissionKeys`/`unknownRoleKeys`,
`assertKnownPermissionKeys`/`assertKnownRoleKeys` i `UnknownAuthorizationTokenError`.

Dekoratori zovu assert **pri definiciji klase** (module load). Zato build sa typom u dekoratoru **ne
može da se podigne**, isto kao sa nedostajućim obaveznim settingom — a poruka imenuje token i dekorator:
`Unknown authorization permission token "ticket.reed" in @RequirePermissions; not present in the
catalog`. Ovo je svjesna promjena ponašanja: defekt u politici je bio tiha 403-ka za sve osim
SuperAdmina, sada je pad pri podizanju procesa (i pad u test kolekciji, dakle u CI-ju prije mergea).

### 2.3 Evaluator: `UNKNOWN_REQUIREMENT_TOKENS`, prije bypassa

`decideAuthorizationAccess` dobija provjeru koja ide **poslije** praznih tokena i **prije**
`isSuperAdmin` grane:

```ts
if (hasUnknownRequirementTokens(input)) return deny(authorizationDecisionReasons.unknownRequirementTokens);
```

Novi razlog je namjerno odvojen od `INVALID_REQUIREMENT_TOKENS`: prazan token se **uklanja**, nepoznat
se **ispravlja**, pa operater u logu/auditu mora vidjeti koja je od te dvije greške. Provjera pokriva i
metadata koja nije nastala kroz dekorator (ručni `SetMetadata`, reflektor-double u testu, buduća
dinamička politika).

### 2.4 Resource policy: `UNKNOWN_PERMISSION_KEY`

`evaluateResourcePolicy` odbija nepoznat ključ **prije** SuperAdmin grane. Razlog je nov i u
`ResourcePolicyDecision['reason']` uniji. Spec `evaluate-resource-policy.spec.ts` je pritom prebačen sa
sintetičkog `'resource.read'` na stvarni `permissionKeys.assetRead` — test koji dokazuje scope pravila
više ne koristi token koji ne postoji.

### 2.5 Katalog permisija je vezan za katalog tokena

`PermissionCatalogEntry.key` je sada `PermissionKey`, pa red u RBAC matrici ne može imenovati
nepermisiju. Suprotan smjer (svaki token ima svoj red) tip ne pokriva, zato je dodat test koji broji:
**72** tokena ⇄ **72** unikatna reda, bez razlike u oba smjera.

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `authorization-policy-token-contract.spec.ts` (novi) | **12** — compile-time (`@ts-expect-error` × 4), module load (poruka imenuje token i dekorator, svi nepoznati tokeni u jednoj poruci, metadata oblik `any`/`all`), predikati, request-time (ručni `SetMetadata` → `UNKNOWN_REQUIREMENT_TOKENS` za lokalnog SuperAdmina, isti za rolu, „nema nijednog stringa" → `MISSING_AUTHORIZATION_REQUIREMENT`) |
| Dokaz da su `@ts-expect-error` linije stvarno provjerene | scratch spec bez `@ts-expect-error` pada u Jestu sa `TS2345 … not assignable to parameter of type 'PermissionKey'` — ts-jest dijagnostika je uključena, pa bi i *neiskorišten* `@ts-expect-error` (TS2578) oborio suite |
| `evaluate-authorization-access.fail-closed.spec.ts` | **10** (sa 6): nepoznata permisija i nepoznata rola odbijene za lokalnog SuperAdmina, isti račun sa stvarnim tokenom prolazi, prazan token ostaje `INVALID_REQUIREMENT_TOKENS` |
| `evaluate-resource-policy.spec.ts` | **7** (sa 4): `UNKNOWN_PERMISSION_KEY` za SuperAdmina, `SUPER_ADMIN_ALLOWED` za stvarni ključ, prazan ključ ostaje `INVALID_INPUT` |
| `src/modules/authorization` (Jest) | **29** suite / **180** testa prolazi (2 integraciona preskočena) |
| `authorization|announcements|status-page` | **58** suite / **346** testa (5 integracionih preskočeno) |
| `users|rbac|knowledge-base` | **72** suite / **433** testa (15 preskočeno) |
| `src/app.module.spec.ts` | ✓ **2** — pun `AppModule` se kompajlira, dakle svaki dekorator u grafu je prošao runtime assert (dokaz da „pad pri podizanju" nije pogodio nijednu stvarnu politiku) |
| `npm run build` | ✓ `nest build` (uključuje svih 255 call siteova dekoratora) |
| `npm run lint` | **0** grešaka (6 postojećih `no-explicit-any` upozorenja) |
| `npm run wiring:check` | ✓ 99 controllera, **637** ruta (nepromijenjeno) |
| `npm run audit:traceability` | 698/698, P1 175 · P2 371 · P3 152 |
| `node scripts/check-route-test-coverage.mjs` | ✓ 142/350, baseline 208 — bez pomaka |
| CI (PR [#81](https://github.com/mudzy992/help-desk-enterprise/pull/81), run [`46435639700`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46435639700)) | **prvi prolaz pao** na `Backend PostgreSQL + Redis integration` (v. §3.1), poslije popravke fixtura ✓: integracija **15m53s**, Backend build + test **5m8s**, container + supply chain **3m54s**, Frontend build + test **4m43s**, Docs guard **8s**, CI gate, k6 [`46435639944`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46435639944) ✓ 8m31s. `E2E critical flows` je na ovom runu `skipping` (workflow preskače E2E po scopeu izmjene) |
| Trijažni dispatch [`46435637820`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46435637820) | `specs=01`, `retries=0`: `E2E critical flows` ✓ **30,8 s**, `Playwright (results.json): 1 passed, 0 failed, 0 flaky, 0 skipped` — dakle stack se vratio i smoke prolazi. **Ne** dokazuje da ovaj paket radi: E2E job ne gradi aplikaciju, nego ide na deployovani stack (v. §3.1) |

### 3.1 Šta je CI našao prvog prolaza

Prvi PR run je pao na `Backend PostgreSQL + Redis integration`, i to **zbog ovog paketa**:
`evaluate-resource-policy.integration.spec.ts` je za matricu scopeova kreirao **izmšljenu** permisiju
(`it.resource.read.<stamp>`) i nad njom očekivao `allowed: true`. Pošto evaluator sada odbija ključ
kojeg katalog ne poznaje, test je modelovao politiku koju produkcija ne može imati. Fixture je zato
prebačen na stvarni `permissionKeys.assetRead` (upsert; red se briše samo ako ga je test i napravio).
Nalaz je zadržan kao dokaz da pravilo radi: sintetički tokeni više ne prolaze, ni u testovima.

`E2E critical flows` je u istom runu pao ranije (`01-ticket-create`, 90 s timeout na klik u katalogu), ali
sa drugačijim uzrokom: stranica je prikazivala „Status instalacije nije moguće provjeriti — server nije
odgovorio", tj. `GET /install/status` nije odgovorio prije nego što se katalog uopšte renderovao. Ta ruta
**nema** permission zahtjev, a pun `AppModule` se kompajlira u `app.module.spec.ts` (2/2).

Ovdje treba biti precizan, jer se lako pročita kao „E2E je potvrdio paket": **E2E job ne gradi aplikaciju.**
Checkout uzima `e2e/` (specove i helpere) sa brancha, ali Playwright ide na `vars.E2E_BASE_URL` /
`vars.E2E_API_URL`, tj. na revision koji je Coolify zadnje podigao iz `master`-a (secreti daju samo aktere i
opcioni SSH tunel do baze). Zato:
- pad u prvom prolazu **nije mogao** biti ovaj paket — njegov kod uopšte nije bio na stacku;
- trijažni dispatch dokazuje da je stack zdrav i da deployovani `master` prolazi spec 01, a **ne** da W2.55 radi.

Prvi put kada E2E vidi ovaj paket je **noćni full run** (01:00 UTC) nad `master`-om koji sadrži `91f085a1`.
Za ovakvu vrstu izmjene to je i najvažniji sloj (nepoznat token = pad pri podizanju), pa je jedina zamjena za
„boot" bio `app.module.spec.ts`, koji kompajlira cijeli graf i time prođe kroz svaki dekorator.

## 4. Granica — šta ovo ne tvrdi

- **Baza nije tipizirana.** `AuthorizationAssignment.permissionKeys` i `roleKey` ostaju `string[]` /
  `string`: red u bazi može nositi permisiju koja je u međuvremenu uklonjena iz kataloga. To je stanje
  podataka, ne politike; rješava se migracijom/čišćenjem, ne tipom. Ovaj paket tvrdi samo: **politika**
  (ono što kod traži) imenuje stvarne tokene.
- **`readAuthorizationRequirements` namjerno vraća `string[]`.** Da je tamo tip `PermissionKey`, nepoznat
  token bi morao biti odbačen pri čitanju — a odbacivanje **slabljenja** politiku (ruka bi ostala bez
  zahtjeva). Zato token prolazi netaknut i biva odbijen odlukom.
- **Neke funkcije i dalje primaju `string`.** `authorizeResource`/`authorizeAnnouncementAudiences`/
  `authorizeKnowledgeArticle`/`previewRolePermissionImpact` imaju `permissionKey: string` jer im vrijednost
  dolazi i iz paralelnih slojeva (servisi, DTO). Njih štiti **runtime** odbijanje (`UNKNOWN_PERMISSION_KEY`),
  ne compiler; tipizacija bi zahtijevala cast na tim granicama, što je gore od provjere.
- **Nije tipizirano ni:** registar read-only ruta (`admin-read-only-route-registry.ts`, to je spisak
  URL-ova i pokriva ga `BA-authorization-08`), audit allowlista akcija (to su `auth.*` akcije, drugi
  katalog) i edge-client scope mapa u `authorization.constants.ts` (izvedena iz kataloga).
- **Pad pri podizanju je namjeran**, ali jeste promjena: ranije je typo u dekoratoru „radio" (tiha 403),
  sada proces ne starta. Za rollout to znači da se takav build ne može ni pokrenuti — i to je poenta.
- **Lokalno nije izvršen cijeli backend Jest.** Sandbox OOM-uje na punom suiteu (`--runInBand`), pa su
  izvršeni ciljani moduli (authorization/announcements/status-page/users/rbac/knowledge-base, **130**
  suite / **779** testova) i `npm run build`, koji kompajlira sve call siteove. Pun suite i integracija
  su posao CI-ja.

## 5. Reference

- Kod: `authorization.constants.ts` (`PermissionKey`, `AuthorizationRoleKey`, `allAuthorizationRoleKeys`),
  `authorization-key-catalog.ts` (nov), `require-permissions.decorator.ts`,
  `require-all-permissions.decorator.ts`, `require-roles.decorator.ts`, `audit-permissions.decorator.ts`,
  `evaluate-authorization-access.ts`, `authorization-decision-reason.ts`, `evaluate-resource-policy.ts`,
  `permission-catalog.ts`, `tickets/merge/tickets-merge.controller.ts`.
- Testovi: `authorization-policy-token-contract.spec.ts` (nov),
  `evaluate-authorization-access.fail-closed.spec.ts`, `evaluate-resource-policy.spec.ts`,
  `permission-i18n-coverage.spec.ts`.
- Audit: [02-authorization, §10 `BA-authorization-06`](../audits/02-authorization.md#ba-authorization-06--stringly-typed-policy-metadata).
