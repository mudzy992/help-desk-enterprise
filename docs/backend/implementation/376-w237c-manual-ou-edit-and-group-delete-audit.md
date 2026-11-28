# W2.37c — izmjena OU kroz stablo i audit politika brisanja grupe

- **Datum:** 2026-11-30
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** runtime defekt + hardening (nije novi BA nalaz; nastavak `W2.36c` / `W2.37b`)
- **Pogođeni moduli:** `organizational-units`, `directory-sync`, `groups`, `audit-log` + frontend
  (`Org. jedinice`)
- **Migracije:** nema
- **Promjena javnog API ugovora:** nema nove rute; `PATCH /organizational-units/:id` sada **izvodi** DN kad
  `distinguishedName` nije poslan (postojeći pozivaoci koji ga šalju rade isto kao prije)

## 1. Šta je korisnik prijavio

1. **Brisanje grupe vraća 500.** Nijedna grupa se nije mogla obrisati:
   `AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies`.
2. **Izmjena organizacione jedinice i dalje pada na „Ova OU nije u manual-only katalogu“.** Jedinica je u
   stablu, vidljiva je, ali je dijalog za izmjenu odbija prije ijednog zahtjeva — ili, ako kataloški red
   postoji, izmjena ode na **katalošku** rutu i stablo se ne promijeni.

Oba defekta su posljedica istog obrasca: **stablo je već postalo autoritet** (W2.36c za kreiranje, W2.37b za
brisanje), a pojedini slojevi su ostali vezani na katalog i na audit šemu koja nije pratila stvarni payload.

## 2. Defekt 1 — brisanje grupe (audit allowlist)

`delete-group.ts` od `W2.12` piše `metadata: { before, dependencies }`. Registar audit šeme
(`audit-action-schema-registry.ts`) dozvoljavao je samo `before`:

```ts
[auditLogActions.groupDeleted]: schema(['before']),   // prije
[auditLogActions.groupDeleted]: schema(['before', 'dependencies']),   // poslije
```

`prepareAuditEntry` odbija svaki ključ van `allowedKeys` (`AUDIT_METADATA_FIELD_NOT_ALLOWED:<action>:<key>`), a
brisanje grupe piše audit **unutar** transakcije — pa je svako brisanje grupe padalo i **ništa** se nije
obrisalo. Popravka je jedan ključ u allowlisti; `dependencies` je stvarni, namjerni payload (`blocked`,
`detached`, `cascaded`) i pripada auditu brisanja.

**Zašto CI nije uhvatio:** svi postojeći testovi grupa (`group-delete-dependencies.spec.ts`,
`delete-group-scope.spec.ts`, servisni spekovi) mock-aju `recordGroupChange`, pa stvarna politika nikad nije
izvršena. Novi `delete-group.audit-policy.spec.ts` **ne** mock-a audit: `deleteGroup` → `recordGroupChange` →
`appendAuditLog` → `prepareAuditEntry` → `auditLog.create`, i tvrdi tačan `metadata` zapis. Test je provjeren
obostrano: sa starom allowlistom pada sa **istom** greškom koju je korisnik vidio (`…:group.deleted:dependencies`),
sa popravkom prolazi.

## 3. Defekt 2 — izmjena OU ide kroz katalog

### 3.1 Uzrok

- `PATCH /organizational-units/:id` **postoji** i radi ispravno na stablu (mijenja `ouPath`/DN cijele podgrane,
  piše audit, bumpuje reviziju, invalidira scope keš).
- Dijalog za izmjenu je ipak zvao `PATCH /directory-sync/manual-catalog/organizational-units/:externalId`, a
  ekran je **prije** otvaranja dijaloga tražio kataloški red (`resolveCatalogEntry`) i lokalno odbijao s
  `directory.ouNotInCatalog`.
- `updateOrganizationalUnit` **nije** znao za kataloški mirror: rename/reparent/type-change je mijenjao samo
  stablo, pa je mirror ostajao na starom imenu/putanji — a to je isti razred kvara koji je W2.37b uklonio kod
  brisanja (stale mirror ⇒ `DUPLICATE_PATH` pri kasnijem kreiranju, ili „nije u katalogu“ za jedinicu koju
  operater vidi).

### 3.2 Popravka (backend)

`update-organizational-unit.ts`:

1. **DN se izvodi na serveru** kad `distinguishedName` nije poslan: `OU=<ime>,<DN parenta>`; za korijensku
   jedinicu namespace se čita iz stabla (`resolveDirectoryNamespaceSuffix`, isti izvor kao W2.36c). Ako stablo
   nema nijedan `DC=` korijen, izmjena se odbija s `DIRECTORY_NAMESPACE_UNKNOWN` (novi kod u
   `OrganizationalUnitErrorCode`, mapiran na `400`) — pogađanje bi napravilo drugi imenski prostor, tačno onaj
   drift koji paket uklanja. Eksplicitni DN i dalje pobjeđuje (API pozivaoci, import), a izmjena koja ne dira
   ni ime ni parent **ne prepisuje** postojeći DN (npr. promjena samo `type` ne pokreće rewrite podgrane).
2. **Kataloški mirror se usklađuje u istoj transakciji** (`syncCatalogMirror`): redovi podgrane se prepisuju po
   istom rewrite pravilu kao stablo; red same jedinice se **ažurira** (ime, DN, putanja, tip,
   `parentExternalId` kroz usvajanje parenta), a ako red **ne postoji**, jedinica se **usvaja** u katalog
   (`ensureCatalogEntryForTreeUnit`). Svaki slučaj piše `directoryCatalogUnitUpdated`, odnosno
   `directoryCatalogUnitCreated` sa `source: 'organizational_units'` — isti oblik audita kao brisanje u W2.37b.
3. `ensureCatalogEntryForTreeUnit` je izdvojen u `directory-sync/ensure-catalog-entry-for-tree-unit.ts`
   (+ `ensureCatalogEntryForOrganizationalUnitId`) da ga koriste kreiranje, izmjena i usvajanje parenta, bez
   kopije rekurzije.

### 3.3 Popravka (frontend)

- Novi `OrganizationalUnitTreeEditForm`: ista pravila kao forma za dodavanje — **bez DN polja**, parent iz
  **stabla**, ime se provjerava dok se kuca. Šalje **samo** `name`, `parentId`, `type` na
  `PATCH /organizational-units/:id` (novi `updateOrganizationalUnit` u `organizational-units-api.ts`).
- Lista parenta **isključuje jedinicu i njenu podgranu** (`collectSubtreeUnitIds`) — jedinica se ne može
  premjestiti u sebe; server to i dalje odbija (`CIRCULAR_HIERARCHY`), ali do greške ne mora doći.
- Provjera duplog `ouPath` ignorše **vlastitu** podgranu, pa preimenovanje ne prijavljuje lažni konflikt.
- `OrganizationalUnitCatalogForm` i `use-organizational-unit-catalog-form-state` su **uklonjeni**: bili su
  jedini preostali pozivalac kataloške PATCH rute za OU. `resolveCatalogEntry`/`handleSaved` (i njihovo
  „nije u katalogu“/„pokreće se očitavanje“ stanje) su uklonjeni iz `use-manual-directory-catalog-actions`;
  zamjenjuje ih `handleUpdated`, koji prijavljuje **neuspjeh osvježavanja** kao neuspjeh osvježavanja (upis je
  već commitovan), a ne kao neuspjeh izmjene.
- Greške izmjene su **prevedene po kodu** (`describeUpdateError`): `DUPLICATE_OU_PATH` /
  `DUPLICATE_DISTINGUISHED_NAME` (sa putanjom), `INVALID_NAME` (razlog), `INVALID_PARENT`/`NOT_FOUND`,
  `CIRCULAR_HIERARCHY`/`SELF_PARENT`, `DIRECTORY_NAMESPACE_UNKNOWN`, `FORBIDDEN`. Backendova engleska rečenica
  ne stiže na ekran — guard `check-api-error-i18n.mjs` to i provjerava.

## 4. Acceptance (provjereno)

| Zahtjev | Dokaz |
| --- | --- |
| Brisanje grupe prolazi uz `dependencies` u auditu | `delete-group.audit-policy.spec.ts` (stvarni `prepareAuditEntry`, tvrdi `metadata`) — sa starom allowlistom pada sa `AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies` |
| Izmjena OU radi bez kataloškog reda | `update-organizational-unit.mirror.spec.ts` — „edits a unit that exists only in the tree and adopts it into the mirror“ |
| Preimenovanje prepisuje `ouPath`/DN podgrane **u stablu i u mirroru** | isti spek, prvi test (i `parentExternalId` ostaje lanac) |
| Premještanje pod novi parent izvodi DN i usvaja novi parent u katalog | isti spek, drugi test |
| Izmjena samo `type` ne dira DN/putanju | isti spek, četvrti test |
| Nema `DC=` korijena ⇒ jasna greška, bez djelimičnog upisa | isti spek, peti test |
| UI šalje `name`/`parentId`/`type` (nikad DN) na OJ rutu | `organizational-unit-tree-edit-form.spec.tsx` |
| UI ne nudi jedinicu ni njenu podgranu kao parenta | isti spek |
| Greške izmjene su prevedene (bez backendove rečenice) | isti spek (`ouUpdateDuplicate`, `ouUpdateNamespaceUnknown`) |
| Izmjena ne pokreće materijalizaciju kataloga | `use-manual-directory-catalog-actions.spec.tsx` |

## 5. Šta ovaj paket ne tvrdi

- Ne mijenja `BA-organizational-units-03` (stale-snapshot hierarchy rewrite) ni `-04` (DB case identitet) —
  oba i dalje traže lock/migraciju i ostaju otvoreni.
- Ne uvodi polja `company`/`department` u dijalog (DTO ih i dalje prima za API pozivaoce).
- Ne mijenja ponašanje `manual_catalog` čitanja ni LDAPS toka.
- Ne tvrdi da su svi pozivaoci kataloške PATCH rute uklonjeni izvan OU ekrana; ruta ostaje za ručni katalog
  kao takav, samo je OU ekran više ne koristi.

## 6. Dokazi lokalno

- Backend: `organizational-units` **19 suite / 104 testa**, `+ directory-sync | groups | audit-log | common/ldap`
  (vidi izvještaj paketa).
- Frontend: `tsc -b`, `eslint`, `vitest` (**1.937 testova**), `i18n:check`, `check-api-error-i18n`,
  `check-a11y-static`, `check-theme-contrast`, `check-install-aurora`, `check-docs-content`,
  `check-backend-findings` — zeleno.
