# W2.54 — `BA-authorization-05`: capability response nosi scope, ne samo permisiju

**Datum:** 2026-12-30 · **Nalaz:** `BA-authorization-05` (P3, `authorization` + frontend session) · **Status:** zatvoreno · **Veličina:** M

## 1. Nalaz — i šta je od njega stvarno ostalo

`GET /auth/session` je vraćao `permissionKeys` kao **union** svih ključeva iz svih assignmenta i
izgubio je organizacionu jedinicu i servis uz svaku permisiju. Klijent je zato mogao pokazati
instalacijsku akciju korisniku koji tu permisiju ima **samo u jednoj jedinici**, a backend bi je
odbio — pogrešan capability UX, bez bypassa (guard je oduvijek provjeravao scope).

Prvi korak je bio izmjeriti gdje ta razlika stvarno pravi štetu, umjesto popraviti „sve što koristi
`permissionKeys`". Provjera je dala oštru granicu:

- **Rute bez OU/service scope locatora** — `@RequirePermissions(...)` i ništa više: `/settings`,
  `/config-versions` (`settings.write`), `/ops/health` i alerti, `/audit-log/export`,
  `/integration-queue`, `/integrations/teams`, `/privacy`. Za njih evaluator u grani
  `requireOrganizationalUnitScope === false` **odbija** assignment sa `organizationalUnitId !== null`
  (i isto za `serviceId`), osim permisija iz `scopeAgnosticPermissionKeys` (`oncall.read`,
  `oncall.manage`). Scoped grant je tu uvijek `403`.
- **Rute sa OU scopeom** — npr. `/reports` (`@RequireOrganizationalUnitScope`) i modulski pregledi
  (`asset.read`, `problem.read`, `change.read`) — tu je scoped grant **upotrebljiv**, jer servis
  filtrira kolekciju po scopeu. Za njih union ostaje tačan odgovor.

Dakle nalaz nije bio „union je pogrešan", nego „union je **jedini** odgovor": nedostajala je druga
polovina iste činjenice — smije li se permisija koristiti **bez** scopea.

## 2. Korekcija

### 2.1 Backend: `grants` + `globalPermissionKeys`, izvedeni pozivom u evaluator

`CurrentSessionResponse` (`current-session.types.ts`) dobija dva polja:

- `grants: { permissionKey, organizationalUnitId, organizationalUnitPath, serviceId }[]` — po jedan
  red po (permisija, scope), deduplikovan i deterministički sortiran (permisija → putanja → servis).
  `null` u scope poljima znači „nije ograničeno";
- `globalPermissionKeys: string[]` — permisije koje se smiju koristiti **bez** OU/service scopea.

Ključna odluka: `globalPermissionKeys` se **ne računa novim pravilom**. Za svaku kandidat-permisiju
(`allPermissionKeys` za SuperAdmin bypass, inače union grantova) mapper pita
`evaluateAuthorizationAccess` nad **stvarnim** kontekstom, sa zahtjevom koji traži samo tu permisiju i
nema scope locator:

```ts
evaluateAuthorizationAccess({
  context,                     // isti kontekst koji vidi guard
  requiredRoles: [],
  requiredPermissions: [permissionKey],
  organizationalUnitId: null, organizationalUnitPath: null, serviceId: null,
  requireOrganizationalUnitScope: false, requireServiceScope: false,
});
```

Time se ne mogu razići tri stvari koje bi kopija pravila razišla: `scopeAgnosticPermissionKeys`
allowlista, oba `else if` brancha i **SuperAdmin bypass vezan za `isLocalOnly`** (račun iz imenika
dobija `superAdminNotLocalOnly` deny, pa mu `globalPermissionKeys` ostaje prazan iako ima ulogu).

`permissionKeys` **zadržava** značenje „drži negdje" (union grantova) — postojeći potrošači koji
pitaju „mogu li uopšte otvoriti modul" ne mijenjaju ponašanje; mijenja se samo odgovor na pitanje
„mogu li to uraditi instalacijski".

### 2.2 Frontend: drugo pitanje, fail-closed

- `useSessionCapabilities()` dobija `hasGlobalPermission` uz `hasPermission`. Ako backend ne pošalje
  `globalPermissionKeys` (stariji API), odgovor je `false` — **ne** fallback na union. Nema
  over-grantinga; polje je u parseru opciono da takav backend ne sruši sesiju.
- `parseCurrentSession` validira `globalPermissionKeys` i `grants` **kada postoje**
  (`sessionGrant`: `permissionKey` neprazan string, tri scope polja `string | null`), pa neispravan
  scope ne ulazi u keš.
- Na globalnu sposobnost prevedene su samo instalacijske površine, svaka uz obrazloženje u kodu:
  `canWriteSettings`, `adminOpsVisibility` (`health`, `manageAlerts`, `auditExport`,
  `integrationQueue`, `teams`), `canOpenPrivacy`, `canOpenTeamsAdminPage`, grana `auditExport` u
  `canOpenReports`, `canWriteConfigVersions`/`canImportConfigPackage` (i stranica konfiguracijskih
  verzija, koja sada prosljeđuje `globalPermissionKeys`).
- Namjerno **ostaju** na unionu: `reportsExport` (ruta prima OU scope), `asset.read`, `problem.read`,
  `change.read`, `oncall.read` — skrivanje modula od scoped korisnika bilo bi nova greška iste vrste,
  samo u drugom smjeru.

### 2.3 Ugovor protiv railaženja

Novi `to-current-session-response.global-scope.contract.spec.ts` pita **oba** odgovora za matricu
konteksta i tvrdi ekvivalenciju:

> `globalPermissionKeys` sadrži ključ ⇔ ruta koja traži taj ključ bez OU/service scopea je dozvoljena.

Matrica: 4 oblika scopea (globalno, jedinica, servis, jedinica+servis) × 6 permisija
(`settings.write`, `user.manage`, `organizationalUnit.manage`, `group.manage`, `oncall.read`,
`ticket.attachments.download`), mješoviti kontekst (ista permisija kroz dva scopea), lokalni
SuperAdmin, **direktorijski** SuperAdmin, kontekst bez dodjela i jedan unit-scoped assignment sa
**cijelim** katalogom („domain admin") gdje se tvrdi da nijedan ključ nije globalan i da je izlaz
sortiran i bez duplikata.

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `to-current-session-response.spec.ts` | **9** (sa 4): scoped OU grant nije globalan, mješoviti scope (jedna permisija, dva scopea, jedan globalni), service-scoped grant nije globalan, direktorijski SuperAdmin nema bypass, `oncall.read` je globalan i kad je scoped |
| `to-current-session-response.global-scope.contract.spec.ts` (novi) | **29** — ekvivalencija sa `evaluateAuthorizationAccess` za 24 kombinacije + 5 kontekstualnih slučajeva |
| `src/modules/authorization` + `src/common/principal-context` | **32** suite / **175** testa prolazi (5 integracionih suiteova preskočeno bez `PRIVACY_IT_DATABASE_URL`) |
| `npm run build` (backend) | ✓ `nest build` |
| `npm run lint` (backend) | **0** grešaka (6 postojećih `no-explicit-any` upozorenja) |
| `npm run wiring:check` | ✓ 99 controllera, **637** ruta (nepromijenjeno) |
| `npm run audit:traceability` | 698/698, P1 175 · P2 371 · P3 152 |
| `node scripts/check-route-test-coverage.mjs` | ✓ **142/350**, baseline 208 — bez pomaka |
| `tsc --noEmit -p tsconfig.app.json` (frontend) | ✓ |
| `npm run lint` / `npm run format:check` (frontend) | ✓ / ✓ |
| `vitest run` (frontend) | **484** fajla / **1951** test prolazi |
| Ciljani frontend spekovi | `admin-access` **5**, `route-access` **14**, `use-session-capabilities` **3**, `critical-api-parsers` **8**, `config-version-helpers` **5**, `config-versions-page` **2** |
| CI (PR [#80](https://github.com/mudzy992/help-desk-enterprise/pull/80), run [`46420634646`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46420634646)) | ✓ svi poslovi: Backend build + test **7m6s**, PostgreSQL + Redis integracija **23m34s**, container + supply chain **4m21s**, Frontend build + test **2m42s**, Docs guard **11s**, **E2E critical flows 11m28s** (`Playwright (results.json): 28 passed, 0 failed, 0 flaky, 0 skipped`), CI gate; `E2E install wizard` i inventory `skipping` (scope izmjene); k6 smoke [`46420634589`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46420634589) ✓ **8m45s** |

## 4. Granica — šta ovo ne tvrdi

- **Guard se ne mijenja.** Nema izmjene `evaluate-authorization-access.ts`, nema nove rute, nema
  migracije. Backend je i prije ovog paketa odbijao scoped grant na globalnoj ruti; paket mijenja
  **ugovor prema klijentu**, pa se enforcement ne pomjera na frontend ni u jednom scenariju.
- **`permissionKeys` ostaje over-approksimacija.** Klijent koji i dalje čita samo to polje ponaša se
  kao prije — pa i pogrešno. Zato je popravka urađena na potrošačima koji gate-uju instalacijske
  površine; ostali (modulski pregledi) i treba da koriste union.
- **Direktorijski SuperAdmin:** `permissionKeys` i dalje nabraja permisije iz assignmenta, iako
  evaluator takvom računu odbija **svaki** zahtjev (`superAdminNotLocalOnly`). `globalPermissionKeys`
  je prazan, pa lažne globalne sposobnosti nema; union ostaje netačan na način koji nije ovaj nalaz
  (račun ne može koristiti ni jednu rutu).
- **Nema novog E2E speca.** Ugovor je dokazan protiv **stvarnog** evaluatora u unit sloju i kroz
  frontend parser/capabilities testove; HTTP put sa dva OU-a i dva računa ostaje posao noćnog E2E
  seta, koji ovaj paket ne mijenja. Zeleni `E2E critical flows` (**28/28**) u PR-u dokazuje da
  postojeći tokovi nisu regresirani — **ne** da scoped matrica radi kroz browser, jer je nijedan
  spec ne izvodi.
- **`isSuperAdmin` prečica je zadržana.** Sve površine iz §2.2 i dalje imaju `isSuperAdmin ||`
  uslov koji je postojao i prije paketa. Za **lokalnog** SuperAdmina to je tačno (evaluator mu
  dozvoljava sve, pa je i `globalPermissionKeys` pun); za račun iz imenika prečica bi prikazala
  površinu koju backend odbija (`superAdminNotLocalOnly`) — ali takav račun ne može koristiti ni
  jednu rutu, pa je nalaz kozmetički i ostaje uz `BA-authorization-06`/identitetski ugovor, ne u
  ovom paketu. Namjerno nije „popravljeno" tiho: uklanjanje prečice bez `isLocalOnly` provjere
  zaključalo bi instalacijskog administratora u split deploymentu.
- **Split deployment nije pokriven.** Ako bi frontend išao ispred backend-a, `hasGlobalPermission`
  vraća `false` do prve sesije sa novim poljem (settings write i ops kartice se ne prikazuju). U
  ovom repozitoriju frontend i backend se isporučuju istim imageom, pa je to dokumentovan, a ne
  dozvoljen scenario.
- `BA-authorization-06` (stringly typed policy metadata), `-07` (dupli guardovi) i `-08` (exact-path
  normalizacija) ostaju otvoreni — P3, `W2.55`+.

## 5. Reference

- Kod: `backend/src/modules/authorization/{current-session.types.ts,to-current-session-response.ts}`,
  `frontend/src/lib/session/{use-session-capabilities.ts,admin-access.ts,route-access.ts}`,
  `frontend/src/lib/config-versions/can-access-config-versions.ts`,
  `frontend/src/services/{session-api.ts,critical-api-parsers.ts}`.
- Testovi: `to-current-session-response.spec.ts`,
  `to-current-session-response.global-scope.contract.spec.ts`, `admin-access.spec.ts`,
  `route-access.spec.ts`, `use-session-capabilities.spec.tsx`, `critical-api-parsers.spec.ts`,
  `config-version-helpers.spec.ts`.
- Audit: [02-authorization, §10 `BA-authorization-05`](../audits/02-authorization.md#ba-authorization-05--capability-response-bez-scopea).
