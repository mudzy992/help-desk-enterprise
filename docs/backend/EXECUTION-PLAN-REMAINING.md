# Plan izvršenja preostalih valova (W1, W2, W3, W9, W8, W10, W11)

**Osnova:** `master` @ `2b0aaf3` (Val 7 zatvoren W7.114 / PR #16)<br>
**Datum:** 2026-11-24<br>
**Izvor brojeva:** `docs/backend/backend-findings-plan.json` + `npm run audit:traceability` — 696 nalaza, **332 zatvoreno / 364 otvoreno** (P1 88 · P2 195 · P3 81)<br>
**Status plana:** **aktivan ugovor** — ovo je redoslijed rada, ne želja. Mijenja se samo po §1.6.

## 1. Pravila kojih se striktno držim

1. **Jedan nalaz = jedan paket.** Kod + testovi + `audits/<modul>.md` + `BACKEND-FINDINGS-REGISTER.md` + `BACKEND-IMPLEMENTATION-MASTER-PLAN.md` + `backend-findings-plan.json` + implementacijski dokument + ledger ovog plana — **u istom commitu**. Docs-only push ne pokreće CI, pa se dokumentacija nikad ne odvaja od koda.
2. **Nijedan paket ne počinje na nerazjašnjenom crvenom baseline-u.** Faza 0 (trijaža dnevnog full CI-ja) je kapija: klasa kvara (kod / okolina / stack) se dokumentuje prije prvog paketa.
3. **Redoslijed iz §3–§9 je obavezujući.** Unutar wave-a: prvo svi **P1**, pa **P2**, pa **P3**, redom kojim su navedeni.
4. **Izvještaj nakon paketa završava obavezno** linijom `Sljedeći paket: <ID> (BA-<nalaz>) — <razlog u jednom redu>`. Ako predlažem izmjenu reda, u istom izvještaju piše šta se mijenja i zašto, a plan se ažurira u sljedećem commitu.
5. **Standard dokaza:** (a) test koji pada prije i prolazi poslije; (b) za DB/Redis temu integration test ili dokumentovano zašto nije izvodljiv; (c) za korisniku vidljivo ponašanje E2E + `dispatch specs="<n>"`; (d) `nest build`, `eslint --max-warnings=0`, `wiring:check`, `audit:traceability` sa brojevima; (e) CI run ID-evi (push + PR, E2E kad je primjenjivo).
6. **Odstupanje** je dozvoljeno samo ako je zapisano u ledgeru (§12), obrazloženo zavisnošću ili novim dokazom i u istom commitu kao paket. „Usput bih još ovo” nije odstupanje — to je novi nalaz i ide u registar.
7. **Nepromjenjive granice:** ne diram pre-existing eslint warninge u `problem-owner-eligibility.spec.ts` i `sla-scan-failure-quarantine.spec.ts`; ne diram flaky `admin-ops-i18n-coverage.spec.ts` / `break-glass-command.integration.spec.ts`; E2E/CAPTCHA problem rješavam na stacku (Admin → Sigurnost), ne izmjenom speca; telemetrija nikad ne nosi raw korisnički termin (samo hash/length).
8. **Migracije i owner odluke traže se prije početka paketa** koji ih traži (§11), ne usput.
9. **Wave je zatvoren** samo kad svi njegovi BA ID-evi imaju `zatvoreno` u generisanom planu **i** kad su acceptance gateovi iz §10 ispunjeni.
10. **Oznaka paketa = red izvršenja.** Ako nalaz uleti ranije od svog mjesta u §4, uzima **prvi slobodan broj**
    (kao `W2.17`–`W2.21` za auth klaster), a sve preostale oznake u tom valu se **preračunaju u istom commitu** —
    tabela staro→novo ide u §4.6. Time nikad ne postoje dvije oznake za isti broj niti rupa u nizu; istorija
    (spojeni closeouti, komentari u kodu) se **ne prepisuje**.

## 2. Faze

| Faza | Šta | Zašto tu |
| --- | --- | --- |
| **0** | Trijaža dnevnog full CI-ja | Nijedan dokaz novog paketa ne visi o nerazjašnjenom crvenom runu |
| **1** | Val 1 — P1 slice: `xcut-08`, `xcut-18`, `xcut-20` (W1.5–W1.7) | Jedini P1 Vala 1 (destruktivni CLI) + dva jeftina security nalaza, nezavisni od svega |
| **2** | **Val 2** — 57 nalaza (W2.9–W2.65) | Substrat koji svi čitaju: OU/groups scope i sesija — i Val 8 (directory-sync, Teams, policy packs). Prvo ovdje = nema dvostrukog popravljanja |
| **3** | **Val 3** — 72 nalaza (W3.12–W3.83) | Integritet: change-log, config-versioning, privacy, SIEM, secreti. Naslanja se na Val 2, priprema Val 9/10 |
| **4** | Val 1 — ostatak: 14 nalaza (W1.8–W1.21) | Platformski dokazi (migration linter, readiness, Redis, metrike, CLI framework) |
| **5** | **Val 9** — 70 nalaza + plan paket `W9.0` | Health/observability/ops-health/docs; tu se zatvaraju readiness/metrike teme Vala 1 |
| **6** | **Val 8** — 148 nalaza + plan paket `W8.0` | Najveći val, ali **posljednji od domena** |
| **7** | **Val 10** — CLI, data-repair, migration closure | Koristi CLI framework iz Vala 1 i audit trag iz Vala 3 |
| **8** | **Val 11** — regression, recovery drill, rescore, acceptance | Završni gate |

**Zašto Val 2 prije Vala 1:** Val 1 ima **1 P1** i on je izolovan (CLI), a 12 od 14 P2 su „dokaz/ugovor nedostaje” čiji kod živi u Val 9/10 — prvo njih znači raditi ih dvaput. Val 2 nosi **13 P1** u kodu koji svi ostali zovu.

**Zašto Val 9 prije Vala 8:** install acceptance (Val 8, `31 — install`) traži health/readiness dokaz, a Val 1 readiness/metrike nalazi se zatvaraju u Val 9 paketima.

### 2.1 Faza 0 — baseline dnevnog full CI-ja (2026-11-24, **zatvoreno**)

| Run | Šta je pokazao |
| --- | --- |
| [`45376798360`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45376798360) — `schedule`, `master` @ `2b0aaf3` | Kodni poslovi **zeleni** (backend build + pun Jest, PostgreSQL/Redis integracija, frontend, docs guard, container/supply-chain). Full E2E: **125 passed / 2 failed / 3 flaky / 1 skipped** (61 min). API outage: `/health` nedostupan **10:55–11:43** (48 min). |
| [`45387603494`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45387603494) — trijaža `specs="12,48"`, `retries=0` | **48 prošao** ⇒ pao je zbog outage-a, ne koda; spec **netaknut** (env problem se ne rješava izmjenom speca). **12 pao ponovo** istim brojevima (1 preview red, 2 tražena) ⇒ stvarni defekt u testu. |
| [`45388019952`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45388019952) — `specs="12"` sa popravkom | **1 passed / 0 failed** iz prvog pokušaja. |

**Spec 12 — šta je bilo i šta je popravljeno (`4bdccfc`, test-only).** Audit lista je **najnovijih 50 redova cijelog OU dnevnika** i nema filter po akciji. Test je napravio tri zapisa (API preview, UI preview, CSV export) i onda **jednim** pitanjem na kraju tražio „jesu li oba preview reda još na prvoj strani”. Na instalaciji sa 145 otvorenih tiketa (157 u group inboxu) odgovor zavisi od svega što instanca u međuvremenu upiše — red napisan par sekundi ranije legitimno ispadne sa stranice, iako se proizvod ponaša tačno kako je projektovan (svaki preview se audituje **prije** nego redovi napuste servis). Popravka zadržava sve tri tvrdnje (forward_ping_pong preview, monthly_kpi preview sa `boundaries`/`windowMode`, `reports.export` sa `format`/`pack`/`from`) i provjerava svaki zapis **odmah nakon njegove akcije**, pa red koji je taj poziv upisao stoji na vrhu stranice umjesto da se takmiči sa nepovezanim saobraćajem. Helper pri neuspjehu ispiše šta je stranica stvarno sadržavala (akcija + pack), pa sljedeći crveni run objašnjava sebe.

**3 flaky i 1 skipped.** Dva flaky su eksplicitni `UND_ERR_CONNECT_TIMEOUT` na `api.desk.ba101.top` (42-catalog-sla-routing-ux, 44-on-call), treći (`09-config-ops`) je `CONFIG_CATALOG_STATE_CONFLICT` — sve unutar prozora outage-a. `1 skipped` je namjeran: `38-users-groups-rbac` destruktivna SuperAdmin trka traži izolovanu instalaciju sa **tačno jednim** aktivnim lokalnim SuperAdminom i jednim assignmentom; ovaj stack ih ima više i test sam navede razlog. Skip nije prolaz i ostaje vidljiv.

### 2.2 Faza 0 — full run na grani poslije popravke (2026-11-24, **zatvoreno**)

| Run | Šta je pokazao |
| --- | --- |
| [`45391299267`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45391299267) — full E2E na `4bdccfc` (128 testova, 1 retry) | **128 passed / 2 failed / 0 flaky / 1 skipped**. Spec 12 i 48 **prošli**. Nova dva pada su oba unutar **drugog** outage-a istog dana (`/health` pao `12:35:01–13:06:17`, 31 min): `55-session-refresh-draft:6` (timeout, CI ga sam označio `[stack-suspect]`) i `59-notifications-realtime:9` (nema Socket.IO konekcije dok API ne odgovara). |
| [`45400198567`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45400198567) — trijaža `specs="55,59"`, `retries=0` | **4 passed / 0 failed** na prvom pokušaju ⇒ oba su isključivo outage. Nijedan spec nije mijenjan. |

**Operativni rizik za baseline (bitno za Val 8/9, ne za kod).** Demo stack je danas pao **dva puta** (48 min i 31 min). CI to sam prepoznaje i piše „STACK OUTAGE — infrastructure, not a code regression”, ali svaki takav prozor pravi lažno crvene specove. Zaključak za dalje: **crveni E2E se prvo čita kroz outage prozor** (`/health` interval u summary-ju), pa se tek onda trijažira pojedinačno; nightly baseline se smatra čistim kada u prozoru bez outage-a nema padova. Danas je to stanje: 128/128 izvršenih testova prolazi kada stack radi, uz 1 namjeran skip.


## 3. Faza 1 — Val 1, P1 slice (3 paketa)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W1.5` | `BA-xcut-08` | Destruktivni/demo CLI ima write-by-default i hard-delete bez production target guarda, potvrde i audita |
| `W1.6` | `BA-xcut-18` | Request ID je neograničen untrusted input u logovima/envelopeu |
| `W1.7` | `BA-xcut-20` | Nema centralnog structured log redaction i exception sanitizer ugovora |

## 4. Faza 2 — Val 2 (57 paketa)

Klasteri su namjerni: nalazi u istom klasteru dijele kod i test harness, pa paket odmah plaća sljedećem.

### 4.1 P1 — scope enforcement: OU / users / groups (5)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W2.9` | `BA-organizational-units-01` | OU control plane ignoriše actor OU/service scope i target hijerarhiju |
| `W2.10` | `BA-users-01` | ADMIN users control plane ignoriše OU/service scope |
| `W2.11` | `BA-organizational-units-02` | Cross-instance stale `ouPath` cache privremeno zadržava pogrešan authorization scope |
| `W2.12` | `BA-groups-01` | Group delete može tiho cascade obrisati/odvezati kritične cross-module resurse |
| `W2.13` | `BA-groups-03` | Fallback invariant dopušta nula ili više fallback grupa u istom OU-u |

### 4.2 P1 — sesija, MFA i privilegovani audit (6)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W2.14` | `BA-authentication-01` | Refresh oživljava session čiji registry red ne postoji |
| `W2.15` | `BA-authentication-02` | Opoziv sesije fail-open krši logout/password-reset garanciju tokom Redis kvara |
| `W2.16` | `BA-authentication-03` | MFA enrollment token i potvrda nisu atomski single-use |
| `W2.22` | `BA-users-03` | Deactivate i identity transitioni ne opozivaju sesije/MFA lifecycle |
| `W2.23` | `BA-security-02` | Bulk reset ostavlja aktivne sesije nakon parcijalnog kvara |
| `W2.24` | `BA-security-03` | Privilegovani auth audit je best-effort i može nestati |

**Ubačeno ranije (red izvršenja, §1.10):** auth klaster je izvršen prije svojih planiranih mjesta i pojeo oznake
`W2.17`–`W2.21`:

| Paket | Nalaz | Status |
| --- | --- | --- |
| `W2.17` | `BA-authentication-04` | izvršeno (planirano `W2.48`) |
| `W2.18` | `BA-authentication-05` | izvršeno (planirano `W2.49`) |
| `W2.19` | `BA-authentication-06` | izvršeno (planirano `W2.50`) |
| `W2.20` | `BA-authentication-07` | izvršeno (planirano `W2.51`) |
| `W2.21` | `BA-authentication-08` | izvršeno (planirano `W2.63`, P3) |

Te planirane oznake su time oslobođene i preostali nalazi su preračunati u §4.6.

### 4.3 P1 — revokacija membershipa i atomičnost korisničkih operacija (2)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W2.25` | `BA-groups-02` | Membership revoke kasni do 30 s za HTTP i do 5 min za WebSocket group room |
| `W2.26` | `BA-users-02` | Kreiranje usera/passworda/role nije atomsko i autorizacija role dolazi prekasno |

### 4.4 P2 (30)

| Klaster | Paketi i nalazi |
| --- | --- |
| Model dozvola (6) | `W2.27` `BA-authorization-03`, `W2.28` `BA-authorization-04`, `W2.29` `BA-rbac-01`, `W2.30` `BA-rbac-02`, `W2.31` `BA-rbac-03`, `W2.32` `BA-rbac-05` |
| Organizacione jedinice (2) | *izvršeno: `W2.36` (`BA-organizational-units-06`), `W2.37` (`-07`), `W2.58` `BA-organizational-units-04`, `W2.59` `-03`, `W2.60` `-05`, `W2.63` `-08`, `W2.64` `-09`* — red zatvoren |
| Grupe (0) | *izvršeno: `W2.39`–`W2.43` (`BA-groups-04`–`08`)* |
| Korisnici (0) | *izvršeno: `W2.44`–`W2.47` (`BA-users-06`–`09`)* |
| Sigurnost (0) | *izvršeno: `W2.51`–`W2.53` (`BA-security-07`–`09`); red P2 zatvoren* |
| Autentikacija (4) | *izvršeno ranije kao `W2.17`–`W2.20` (`BA-authentication-04`–`07`)* |
**Napomena (2026-11-28).** Oznake `W2.33`–`W2.35` iz reda „Organizacione jedinice" potrošene su na `BA-rbac-06`–`08` (planirano `W2.57`–`W2.59`), pa `BA-organizational-units-03`/`-04`/`-05` još nemaju svoju oznaku i uzimaju prve slobodne; `W2.36`/`W2.37` ostaju kako je planirano (`-06` izvršen kao `W2.36`, `-07` je `W2.37`).

**Napomena (2026-12-01, uz `W2.58` — preraspodjela oznaka).** Red P3 je do sada ispisivao `W2.58` `BA-rbac-06`, `W2.59` `BA-rbac-07`, `W2.60` `BA-rbac-08` kao *buduće* pakete, ali su ta tri nalaza isporučena još kao `W2.33`–`W2.35` ([367](implementation/367-w233-ba-rbac-06-distinct-affected-users.md), [368](implementation/368-w234-ba-rbac-07-dto-limits.md), [369](implementation/369-w235-ba-rbac-08-seeder-apply-consent.md)). Oznake `W2.58`–`W2.60` zato su dodijeljene trima **stvarno otvorenim P2** nalazima iz reda „Organizacione jedinice", po težini ispred P3 repa:

| Oznaka | Nalaz | Status |
| --- | --- | --- |
| `W2.58` | `BA-organizational-units-04` — DN case identitet nije enforcean u bazi | izvršen ([399](implementation/399-w258-ba-organizational-units-04-dn-case-identity.md)) |
| `W2.59` | `BA-organizational-units-03` — stale-snapshot hierarchy rewrite | izvršen ([401](implementation/401-w259-ba-organizational-units-03-hierarchy-serialization.md)) |
| `W2.60` | `BA-organizational-units-05` — principal invalidacija nakon mappinga/deletea | izvršen ([402](implementation/402-w260-ba-organizational-units-05-principal-invalidation.md)) |
| `W2.61` | `BA-groups-09` — lista/detail/`mine` bez paginacije i bez scope pushdowna | izvršen ([403](implementation/403-w261-ba-groups-09-group-list-pagination.md)) |
| `W2.62` | `BA-groups-10` — no-op PATCH i dalje piše | izvršen ([404](implementation/404-w262-ba-groups-10-no-op-patch.md)) |
| `W2.63` | `BA-organizational-units-08` — read/rewrite bez granica | izvršen ([405](implementation/405-w263-ba-organizational-units-08-operative-bounds.md)) |
| `W2.64` | `BA-organizational-units-09` — no-op PATCH piše | izvršen ([406](implementation/406-w264-ba-organizational-units-09-noop-patch.md)) |
| `W2.65` | `BA-security-10` — step-up bez abuse limita | izvršen ([407](implementation/407-w265-ba-security-10-step-up-budget.md)) |
| `W2.66` | `BA-security-11` — failure observability | izvršen ([408](implementation/408-w266-ba-security-11-failure-observability.md)) |

Broj paketa se ne mijenja (9 otvorenih nalaza u Valu 2 → `W2.58`–`W2.66`, bez rupe i bez dvostruke oznake).

**Napomena (2026-12-01, uz `W2.59`).** `BA-organizational-units-03` je izvršen kao **`W2.59`** ([401](implementation/401-w259-ba-organizational-units-03-hierarchy-serialization.md)):
jedan transaction-scoped `pg_advisory_xact_lock` nad stablom za sve pisce hijerarhije (create, update/reparent, delete,
create sa directory ekrana, LDAPS apply po redu plana) + snapshot guard koji izmjenu nad zastarjelim stanjem odbija kao
`STALE_HIERARCHY_SNAPSHOT` (409), sa ponovnom provjerom dostupnosti pod lockom. Nema migracije — lock je PostgreSQL
funkcija, a snapshot koristi postojeći `updatedAt`. U redu „Organizacione jedinice" ostaje **`W2.60`**
`BA-organizational-units-05`; oznake `W2.61`–`W2.66` se ne mijenjaju.

**Napomena (2026-12-02, uz `W2.61`).** `BA-groups-09` je izvršen kao **`W2.61`**
([403](implementation/403-w261-ba-groups-09-group-list-pagination.md)): scope aktera se prevodi u
`organizationalUnitId { in: [...] }` prije čitanja (svaka jedinica kroz istu `decideAuthorizationAccess` odluku),
`GET /groups` je stranica sa `total` i keyset cursorom vezanim za filter i scope (`take` kapiran na 100), članovi imaju
vlastiti paginirani read uz preview u detailu, a `/groups/mine` traži eksplicitan `scope`. Nema migracije.

**Napomena (2026-12-03, uz `W2.62`).** `BA-groups-10` je izvršen kao **`W2.62`**
([404](implementation/404-w262-ba-groups-10-no-op-patch.md)): `updateGroup` vraća `{ row, changed }` i pri identičnom
tijelu izlazi prije transakcije (nema `group.update`, `updatedAt` stoji, jedan read umjesto dva), servis objavljuje
scope samo na stvarni upis, a novi request-level marker (`markAdminConfigRequestUnchanged`) daje interceptoru da preskoči
`admin.config.updated` za domen koji handler nije pisao. Wire ugovor nepromijenjen; nema migracije ni frontend izmjene.
Time je red „Grupe" zatvoren do posljednjeg nalaza.

**Napomena (2026-12-03, uz `W2.63`).** `BA-organizational-units-08` je izvršen kao **`W2.63`**
([405](implementation/405-w263-ba-organizational-units-08-operative-bounds.md)): granice su imenovane na jednom mjestu
(stablo 2000, rewrite 1000, stranica korisnika 50/100, preview detalja 50), tree readeri traže `limit + 1` i preko granice
vraćaju `TREE_TOO_LARGE` (409), `GET /:id/users` je keyset stranica sa cursorom vezanim za jedinicu, detalj nosi 50
korisnika + `userCount`, a podstablo iznad granice se odbija kao `SUBTREE_TOO_LARGE` (409) prije tree-wide locka. Nema
migracije ni nove rute. 

**Napomena (2026-12-03, uz `W2.64`).** `BA-organizational-units-09` je izvršen kao **`W2.64`**
([406](implementation/406-w264-ba-organizational-units-09-noop-patch.md)): odluka „piše li se išta" premještena je prije
provjera dostupnosti identiteta, čitanja potomaka i transakcije, pa identičan PATCH vraća trenutni detalj bez `UPDATE`-a,
bez audita i bez bumpa kataloške revizije. Wire ugovor nepromijenjen; nema migracije. Red „Organizacione jedinice" je time
zatvoren do posljednjeg nalaza.

**Napomena (2026-12-03, uz `W2.65`).** `BA-security-10` je izvršen kao **`W2.65`**
([407](implementation/407-w265-ba-security-10-step-up-budget.md)): `start` i `verify` troše budžet po sesiji i purposeu
(`start` 6/60 s, `verify` 4/60 s) preko `SET NX EX` slotova u challenge storeu, prije čitanja kredencijala, pisanja
challengea i `verifyAssertion`; prekoračenje je **429** `STEP_UP_RATE_LIMITED`, uz metric `step-up-throttled` i frontend
mapiranje 429 → `errors.rateLimited`. Nema migracije.

**Napomena (2026-12-03, uz `W2.66`).** `BA-security-11` je izvršen kao **`W2.66`**
([408](implementation/408-w266-ba-security-11-failure-observability.md)): kvarovi izlaze kao parseable događaji sa
zatvorenom klasom, `runId`/`targetId`, `terminal` i `backlog` (bez PII); bulk reset ima metriku `bulk-reset-failures`,
a degradirani rate-limit audit nosi akciju, aktera i `audit-pending`/`audit-unavailable` uz postojeći privileged-audit
alert. Nema migracije. **Time je niz `W2.58`–`W2.66` iz plana izvršen do posljednjeg paketa**; redovi „Grupe",
„Organizacione jedinice" i „Sigurnost" više nemaju otvorenih nalaza iz ovog niza.

**Napomena (2026-12-01, uz `W2.60`).** `BA-organizational-units-05` je izvršen kao **`W2.60`**
([402](implementation/402-w260-ba-organizational-units-05-principal-invalidation.md)): `User.authzVersion` fence i outbox
poruka (`authz.organizational-unit`) commit-uju se sa samim upisom OJ-a (mapping, delete sa kaskadom rola, rename/reparent,
manual katalog delete), a obavezan provider `OrganizationalUnitPrincipalInvalidationDispatcher` ih dostavlja sa
retry/backoff/dead-letter. Servis više ne bumpuje poslije commita — samo objavljuje commitovane verzije. Nema migracije.
Red „Organizacione jedinice" je time zatvoren za P2 nalaze, pa sljedeći paket dolazi iz reda „Grupe":
**`W2.61`** `BA-groups-09`. Otvoreno izvan ovog paketa: `BA-directory-sync-14` (LDAPS materijalizacija i full sync i
dalje invalidiraju poslije commita).

**Napomena (2026-12-01).** Red „Grupe" pomjeren je za jedno: `W2.38` je potrošen na hardening uz `W2.37c` (integritet kapija), pa `BA-groups-04` ide kao **`W2.39`**, a `BA-groups-05`–`08` kao `W2.40`–`W2.43`.


**Napomena (2026-12-01, uz `W2.40`).** `W2.39` (`BA-groups-04`) i `W2.40` (`BA-groups-05`) su izvršeni, pa u redu „Grupe" ostaju tri paketa: `W2.41` `BA-groups-06`, `W2.42` `BA-groups-07`, `W2.43` `BA-groups-08` — sa istim oznakama, bez novog pomaka.

**Napomena (2026-12-01, uz `W2.41`).** `BA-groups-06` je izvršen kao **`W2.41`**, pa u redu „Grupe" ostaju dva paketa: `W2.42` `BA-groups-07` i `W2.43` `BA-groups-08`, sa istim oznakama.

**Napomena (2026-12-02, uz `W2.42`).** `BA-groups-07` je izvršen kao **`W2.42`**, pa u redu „Grupe" ostaje jedan paket: `W2.43` `BA-groups-08`. Red „Korisnici" time počinje od sljedeće slobodne oznake (`W2.44`–`W2.47`), a red „Sigurnost" od `W2.48`; broj paketa se ne mijenja, mijenjaju se samo oznake u tabeli.

**Napomena (2026-12-03, uz `W2.43`).** `BA-groups-08` je izvršen kao **`W2.43`** i red „Grupe" je zatvoren (svih pet nalaza `BA-groups-04`–`08` isporučeno). Red „Korisnici" počinje od `W2.44`, a red „Sigurnost" od `W2.48`, kako je zapisano uz `W2.42`; broj paketa se ne mijenja.

**Napomena (2026-12-04, uz `W2.44`).** `BA-users-06` je izvršen kao **`W2.44`**; u redu „Korisnici" ostaju tri paketa (`W2.45`–`W2.47`), a red „Sigurnost" počinje od `W2.48`. Broj paketa se ne mijenja, mijenjaju se samo oznake.

**Napomena (2026-12-05, uz `W2.45`).** `BA-users-07` je izvršen kao **`W2.45`**; u redu „Korisnici" ostaju `W2.46` `BA-users-08` i `W2.47` `BA-users-09`, sa istim oznakama.

**Napomena (2026-12-06, uz `W2.46`).** `BA-users-08` je izvršen kao **`W2.46`**; u redu „Korisnici" ostaje `W2.47` `BA-users-09`, a red „Sigurnost" počinje od `W2.48`.

**Napomena (2026-12-10, uz `W2.50`).** `BA-security-06` je izvršen kao **`W2.50`**; u redu „Sigurnost"
ostaju tri paketa (`W2.51`–`W2.53`), sa istim oznakama. `W2.51` (`BA-security-07`) je sljedeći.

**Napomena (2026-12-09, uz `W2.49`).** `BA-security-05` je izvršen kao **`W2.49`**; u redu „Sigurnost"
ostaju četiri paketa (`W2.50`–`W2.53`), sa istim oznakama. `W2.50` (`BA-security-06`) je sljedeći.

**Napomena (2026-12-29, uz `W2.53`).** `BA-security-09` je izvršen kao **`W2.53`** i red „Sigurnost" u
P2 je zatvoren (svih šest nalaza `BA-security-04`–`09` isporučeno). Sljedeći je red P3: `W2.54`
(`BA-authorization-05`), sa nepromijenjenim oznakama `W2.54`–`W2.66`.

**Napomena (2026-12-30, uz `W2.54`).** `BA-authorization-05` je izvršen kao **`W2.54`** i red P3 počinje
od njega; `W2.55`–`W2.66` ostaju kako je planirano. Oznake se ne mijenjaju.

**Napomena (2026-12-31, uz `W2.55`).** `BA-authorization-06` je izvršen kao **`W2.55`**; u redu P3 ostaje
`W2.56`–`W2.66`, sa istim oznakama. Sljedeći je `W2.56` (`BA-authorization-07`).

**Napomena (2026-12-01, uz `W2.56`).** `BA-authorization-07` je izvršen kao **`W2.56`**; u redu P3 ostaje
`W2.57`–`W2.66`, sa istim oznakama. Sljedeći je `W2.58` (`BA-rbac-06`).

**Napomena (2026-12-01, uz `W2.57`).** `BA-authorization-08` je izvršen kao **`W2.57`** — kanonska normalizacija
putanje u read-only klasifikatoru. Izmjereno je da je auditova tvrdnja o završnom `/` bila zastarjela (`W2.27` je
izuzeci idu po handler identitetu), a stvarna rupa je bila **case**: `POST /SETTINGS/security` router dostavi
handleru, a klasifikator vrati `null`. Detalji: [`397`](implementation/397-w257-ba-authorization-08-canonical-path.md).
Sljedeći je **`W2.58`** (`BA-rbac-06`).

**Napomena (2026-12-01, uz `W2.58b` — nalaz van registra).** Radnik je svakih 15 minuta ponavljao
`integration_job_dispatch_reconcile_failed ... error=Error`. Uzrok: oba retry puta (`handle-integration-job-failure`
i `IntegrationJobDispatchReconcilerService`) gradila su BullMQ `jobId` kao `${id}:${attempts}`, a BullMQ odbija
custom id sa dvotočkom (`Custom Id cannot contain :`) — pa se **integracijski posao nikad nije retry-jao**, a red je
ostajao `FAILED` i bio ponuđen u svakom sweepu. Popravka uvodi jedan generator id-ja (`-r<attempts>`) i warning koji
nosi i `message`. Detalji: [`400`](implementation/400-w258b-integration-retry-job-id.md).

**Napomena (2026-12-01, uz `W2.57b` — nalaz van registra).** CI je na PR-u #88 našao da `sweepNightly` miješa dva
sata: budžet je računat iz **injektovanog** `now`, a trošen po zidnom satu, pa je sweep za noć koja je već prošla
tiho vraćao `[]` — kao da je budžet potrošen. Popravka je jedan red (budžet od stvarnog ulaska u sweep) plus
regresijski test bez baze. Detalji: [`398`](implementation/398-w257b-retention-sweep-clock.md).

**Napomena (2026-12-01, uz `W2.56a` — CI kapija, bez nalaza iz registra).** E2E mapa specova pokrivala je **13
od 61** speca, pa je **30 od 41** backend modula padalo na fallback `01,02,03,15,22,54,63`. Za `security` i
`sla` taj fallback ne dira modul uopšte, a za `users` samo a11y — dakle **17 već zatvorenih paketa** (`W2.23`,
`W2.24`, `W2.44`–`W2.53`, `W2.56`) imalo je browser kapiju koja ih nije mogla vidjeti. Mapa je dopunjena (21
pravilo, mapirano **41** spec), uvedeni su izuzetci sa razlogom (8 modula, uključujući `policy-packs` kao
`no-spec-yet`) i **census test** koji pada kada modul sa rutama nema ni pravilo ni izuzetak. Detalji:
[`396`](implementation/396-w256a-e2e-spec-selector-census.md).

**Napomena (2026-12-08, uz `W2.48`).** `BA-security-04` je izvršen kao **`W2.48`**; u redu „Sigurnost"
ostaje pet paketa (`W2.49`–`W2.53`), sa istim oznakama. `W2.49` (`BA-security-05`) je sljedeći.

**Napomena (2026-12-07, uz `W2.47`).** `BA-users-09` je izvršen kao **`W2.47`** i red „Korisnici" je zatvoren (svih pet nalaza `BA-users-06`–`09` isporučeno). Time je ispravljena i oznaka u redu „Sigurnost", koja je greškom počinjala od `W2.47`: `BA-security-04` je od sada **`W2.48`**, niz ide do `W2.53` `BA-security-09`. Red P3 se zbog toga pomjera za jedno (`W2.54`–`W2.66`), pa `BA-rbac-06`–`08` postaju `W2.58`–`W2.60`, a `BA-security-10`/`-11` `W2.65`/`W2.66`; broj paketa se ne mijenja (57, bez rupe i bez dvostruke oznake).


### 4.5 P3 (14)

*izvršeno: `W2.54`–`W2.57` (`BA-authorization-05`, `-06`, `-07`, `-08`)* — `W2.58` `BA-organizational-units-04`, `W2.59` `BA-organizational-units-03`, `W2.60` `BA-organizational-units-05` (preuzeto iz reda P2, vidi napomenu uz `W2.58`), `W2.61` `BA-groups-09`, `W2.62` `BA-groups-10`, `W2.63` `BA-organizational-units-08`, `W2.64` `BA-organizational-units-09`, `W2.65` `BA-security-10`, `W2.66` `BA-security-11`

*`BA-authentication-08` je izvršen ranije kao `W2.21`; njegova planirana oznaka (`W2.63`) je time oslobođena. Nakon `W2.47` (2026-12-07) cijeli niz je pomjeren za jedno: `W2.54`–`W2.66`.*

### 4.6 Preračunavanje oznaka (staro → novo)

Zapis uz §1.10: auth klaster (`BA-authentication-04`–`08`) izvršen je kao `W2.17`–`W2.21`, pa su njegove
planirane oznake (`W2.48`–`W2.51`, `W2.63`) oslobođene. Preostali **P1 i P2** nalazi pomjereni su za pet mjesta
(`W2.17`–`W2.47` → `W2.22`–`W2.52`), a **P3** za jedno (`W2.52`–`W2.62` → `W2.53`–`W2.63`), jer se pomak
zatvorio na oslobođenim oznakama. `W2.64`/`W2.65` ostaju iste. Poslije `W2.47` (2026-12-07) red „Sigurnost" počinje od `W2.48`, pa
cijeli Val 2 ima tačno 57 paketa (`W2.9`–`W2.66`), bez rupe i bez dvostruke oznake.

**Dopuna (2026-12-01).** `W2.38` nije otišao na `BA-groups-04` nego na hardening uz `W2.37c`, pa je red „Grupe" pomjeren za jedno: `BA-groups-04` = **`W2.39`**, `-05`–`08` = `W2.40`–`W2.43`. Broj paketa se ne mijenja.

| Staro | Nalaz | Novo |
| --- | --- | --- |
| `W2.17` | `BA-users-03` | **`W2.22`** |
| `W2.18` | `BA-security-02` | **`W2.23`** |
| `W2.19` | `BA-security-03` | **`W2.24`** |
| `W2.20` | `BA-groups-02` | **`W2.25`** |
| `W2.21` | `BA-users-02` | **`W2.26`** |
| `W2.22`–`W2.47` | `BA-authorization-03`–`04`, `BA-rbac-01`–`03`/`05`, `BA-organizational-units-03`–`07`, `BA-groups-04`–`08`, `BA-users-06`–`09`, `BA-security-04`–`09` (26 nalaza, redom iz §4.4) | **`W2.27`–`W2.52`** (+5) |
| `W2.48`–`W2.51` | `BA-authentication-04`–`07` | *izvršeno kao `W2.17`–`W2.20`* |
| `W2.52`–`W2.62` | `BA-authorization-05`–`08`, `BA-rbac-06`–`08`, `BA-groups-09`–`10`, `BA-organizational-units-08`–`09` (11 nalaza, redom iz §4.5) | **`W2.53`–`W2.63`** (+1 na pomak, jer je `W2.48`–`W2.52` već popunjeno P2 nalazima) |
| `W2.63` | `BA-authentication-08` | *izvršeno kao `W2.21`* |
| `W2.64`, `W2.65` | `BA-security-10`, `BA-security-11` | nepromijenjeno |

## 5. Faza 3 — Val 3 (72 paketa)

### 5.1 P1 — privatnost (4)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W3.12` | `BA-privacy-01` | Legal hold write koristi `privacy.view` — izvršen ([409](implementation/409-w312-ba-privacy-01-legal-hold-manage.md)) |
| `W3.13` | `BA-privacy-02` | Anonimizacija je trajno parcijalna pri mid-flight kvaru — izvršen ([410](implementation/410-w313-ba-privacy-02-erasure-step-manifest.md)) |
| `W3.14` | `BA-privacy-03` | Retention Redis lock može isteći i obrisati tuđi lease — izvršen ([411](implementation/411-w314-ba-privacy-03-retention-lease.md)) |
| `W3.15` | `BA-privacy-04` | Audit redaction nije atomska niti chain-safe — izvršen ([412](implementation/412-w315-ba-privacy-04-audit-redaction-epoch.md)) |

### 5.2 P1 — change-log integritet (5)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W3.16` | `BA-clog-05` | Transaction atomarnost nije dio API ugovora; mutation i log mogu commitati odvojeno — izvršen ([413](implementation/413-w316-ba-clog-05-change-log-transaction.md)) |
| `W3.17` | `BA-clog-01` | Missing path se predstavlja kao null; add/remove null promjene potpuno nestaju — izvršen ([414](implementation/414-w317-ba-clog-01-missing-null-op-model.md)) |
| `W3.18` | `BA-clog-02` | Prazni objekti/nizovi nemaju path; create/delete/replace može imati netačan ili prazan diff — izvršen ([415](implementation/415-w318-ba-clog-02-empty-containers.md)) |
| `W3.19` | `BA-clog-03` | Recorder ne provodi reason/action/entity/resource invariants i dopušta međusobno kontradiktoran red — izvršen ([416](implementation/416-w319-ba-clog-03-recorder-invariants.md)) |
| `W3.20` | `BA-clog-04` | Nema centralne redakcije/allowliste; before/after/changes mogu trajno duplicirati secret/PII |

### 5.3 P1 — SIEM webhook (3)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W3.21` | `BA-security-audit-webhook-03` | Proizvoljan HTTP(S) cilj omogućava SSRF i plaintext izvoz |
| `W3.22` | `BA-security-audit-webhook-01` | 24h failure nepovratno odbacuje sigurnosni backlog |
| `W3.23` | `BA-security-audit-webhook-02` | Aktivacija preskače događaje nastale prije prvog ticka |

### 5.4 P1 — postavke i secreti (3) — *prvi paket traži odobrenje migracije*

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W3.24` | `BA-settings-01` | Secret vrijednosti se čuvaju kao plaintext JSON bez envelope encryptiona |
| `W3.25` | `BA-settings-02` | Security konfiguracija i realtime događaj nisu cluster-atomic niti distribuirano invalidirani |
| `W3.26` | `BA-settings-03` | Concurrent dependency write skew može commitovati nevažeće globalno stanje |

### 5.5 P1 — config-versioning: lock, apply, scope (5) — *traži odobrenje migracije*

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W3.27` | `BA-config-versioning-04` | Paralelna aktivacija nema lock/CAS ni DB invariant jednog ACTIVE reda |
| `W3.28` | `BA-config-versioning-05` | Apply/rollback je nedokumentovan replace/upsert/skip hibrid i ACTIVE nije dokaz parityja |
| `W3.29` | `BA-config-versioning-06` | Konfigurisani scopes ne ograničavaju collect/apply; sve domene se i dalje primjenjuju |
| `W3.30` | `BA-config-versioning-03` | Isključena validacija označava DRAFT validnim i dopušta neprovjeren destructive apply |
| `W3.31` | `BA-config-versioning-07` | Export sa settings.write može iznijeti privatne/environment-bound vrijednosti bez step-upa |

### 5.6 P2 (38)

| Klaster | Paketi i nalazi |
| --- | --- |
| change-log (10) | `W3.32` `BA-clog-06`, `W3.33` `BA-clog-07`, `W3.34` `BA-clog-08`, `W3.35` `BA-clog-09`, `W3.36` `BA-clog-10`, `W3.37` `BA-clog-11`, `W3.38` `BA-clog-12`, `W3.39` `BA-clog-13`, `W3.40` `BA-clog-14`, `W3.41` `BA-clog-15` |
| SIEM webhook (6) | `W3.42` `BA-security-audit-webhook-04`, `W3.43` `BA-security-audit-webhook-05`, `W3.44` `BA-security-audit-webhook-06`, `W3.45` `BA-security-audit-webhook-07`, `W3.46` `BA-security-audit-webhook-08`, `W3.47` `BA-security-audit-webhook-09` |
| privacy (7) | `W3.48` `BA-privacy-05`, `W3.49` `BA-privacy-06`, `W3.50` `BA-privacy-07`, `W3.51` `BA-privacy-08`, `W3.52` `BA-privacy-09`, `W3.53` `BA-privacy-10`, `W3.54` `BA-privacy-11` |
| settings (5) | `W3.55` `BA-settings-04`, `W3.56` `BA-settings-06`, `W3.57` `BA-settings-07`, `W3.58` `BA-settings-08`, `W3.59` `BA-settings-09` |
| config-versioning (10) | `W3.60` `BA-config-versioning-08`, `W3.61` `BA-config-versioning-09`, `W3.62` `BA-config-versioning-10`, `W3.63` `BA-config-versioning-11`, `W3.64` `BA-config-versioning-12`, `W3.65` `BA-config-versioning-13`, `W3.66` `BA-config-versioning-14`, `W3.67` `BA-config-versioning-15`, `W3.68` `BA-config-versioning-16`, `W3.69` `BA-config-versioning-17` |

### 5.7 P3 (14)

`W3.70` `BA-clog-16`, `W3.71` `BA-clog-17`, `W3.72` `BA-clog-18`, `W3.73` `BA-clog-19`, `W3.74` `BA-clog-20`, `W3.75` `BA-security-audit-webhook-10`, `W3.76` `BA-security-audit-webhook-11`, `W3.77` `BA-privacy-12`, `W3.78` `BA-privacy-13`, `W3.79` `BA-settings-10`, `W3.80` `BA-settings-11`, `W3.81` `BA-config-versioning-18`, `W3.82` `BA-config-versioning-19`, `W3.83` `BA-config-versioning-20`

## 6. Faza 4 — Val 1, ostatak (14 paketa)

| Paket | Nalaz | Nalaz (naslov) |
| --- | --- | --- |
| `W1.8` | `BA-xcut-13` | Migracije nemaju expand/backfill/contract linter i destruction approval manifest |
| `W1.9` | `BA-xcut-14` | Budući migration timestampi do 2027-10 ruše pouzdanu chronology disciplinu |
| `W1.10` | `BA-xcut-12` | Readiness ne dokazuje schema kompatibilnost, write capability ni queue flow |
| `W1.11` | `BA-xcut-15` | Redis reconnect/offline queue/circuit-breaker i namespace contract nisu potpuni |
| `W1.12` | `BA-xcut-16` | Admin realtime je process-local i gubi cross-replica događaje |
| `W1.13` | `BA-xcut-11` | DB timeout/instrumentation ne pokriva kompletno lock/transaction/dedicated-client ponašanje |
| `W1.14` | `BA-xcut-19` | Globalni guard/filter/interceptor wiring zavisi od feature modula bez centralnog manifest testa |
| `W1.15` | `BA-xcut-21` | Metric cardinality i distributed trace propagation nisu dokazani |
| `W1.16` | `BA-xcut-22` | Nema globalnog/distribuiranog inbound rate limit ugovora |
| `W1.17` | `BA-xcut-25` | CLI-ji nemaju zajednički target fingerprint/operator audit/transaction safety framework |
| `W1.18` | `BA-xcut-26` | Raw body se kopira za svaki JSON request umjesto samo potpisanih webhook ruta |
| `W1.19` | `BA-xcut-27` | Shutdown hooks se uključuju dvaput u API bootstrapu |
| `W1.20` | `BA-xcut-28` | Recent request log je samo process-local volatilni buffer |
| `W1.21` | `BA-xcut-32` | Seed koristi zaseban client mimo common pool/metrics/startup konfiguracije |

Ako se u Fazi 5 pokaže da je nalaz nerazdvojiv od Val 9 koda (npr. readiness iz `39 — health`), zatvara se **u tom paketu**, a ovdje se upisuje „zatvoreno W9.x” — plan to dozvoljava (precedent: `BA-docs-01` zatvoren W2.7, a broji se u Val 9).

## 7. Faza 5 — Val 9 (70 nalaza, plan paket prvi)

`W9.0` = **W9 plan paket** (owner, BA ID lista, zavisnosti od Vala 1/2/3, dokaz po nalazu). Bez njega se ne otvara nijedan W9.x paket. Zatim moduli, **P1 → P2 → P3, ID rastuće** unutar modula:

| Red | Modul | Otvoreno (P1/P2/P3) | Zašto taj red |
| --- | --- | ---: | --- |
| 1 | [`39 — health`](audits/39-health.md) | 14 (1/9/4) | readiness/liveness ugovor je preduslov za install acceptance u Valu 8 |
| 2 | [`40 — observability`](audits/40-observability.md) | 18 (4/10/4) | metrike/trace prije nego ops-health počne da ih tumači |
| 3 | [`41 — ops-health`](audits/41-ops-health.md) | 24 (7/12/5) | najviše P1; troši health+observability primitive |
| 4 | [`42 — docs`](audits/42-docs.md) | 14 (1/8/5) | dokumentacija prati zatvorene ugovore, ne pretječe ih |

## 8. Faza 6 — Val 8 (148 nalaza, plan paket prvi)

`W8.0` = **W8 plan paket** vođen zavisnostima (§12 master plana to i traži): owner po modulu, tačna BA ID lista, W2/W3/W4 preduvjeti, migracijski/rollback plan, integration/E2E dokaz. Zatim moduli, **P1 → P2 → P3, ID rastuće**:

| Red | Modul | Otvoreno (P1/P2/P3) | Zašto taj red |
| --- | --- | ---: | --- |
| 1 | [`33 — policy-packs`](audits/33-policy-packs.md) | 19 (7/9/3) | sigurnosne politike se primjenjuju prije nego instalacija dobije „accept” |
| 2 | [`35 — directory-sync`](audits/35-directory-sync.md) | 23 (8/11/4) | najviše P1; traži OU/groups semantiku iz Vala 2 (zato poslije Vala 2) |
| 3 | [`34 — service-onboarding`](audits/34-service-onboarding.md) | 20 (7/10/3) | 7 P1, naslanja se na policy packs |
| 4 | [`36 — teams`](audits/36-teams.md) | 20 (6/10/4) | vanjski kanal, traži isti scope model |
| 5 | [`37 — edge-extension`](audits/37-edge-extension.md) | 21 (7/10/4) | 7 P1, ali traži Teams/onboarding ugovore |
| 6 | [`31 — install`](audits/31-install.md) | 21 (6/11/4) | instalacija se ocjenjuje zadnja u valu jer troši sve prethodno |
| 7 | [`32 — setup-checklist`](audits/32-setup-checklist.md) | 11 (0/7/4) | nema P1; prati instalacione korake |
| 8 | [`38 — branding`](audits/38-branding.md) | 13 (0/8/5) | nema P1; kozmetika + cache/asset semantika |

## 9. Faze 7–8 — Val 10 i Val 11 (bez novih BA ID-eva)

**Val 10 (`W10.x`)** — CLI, data-repair, migration closure: koristi target-fingerprint/operator-audit framework iz `BA-xcut-25` (W1.x) i redakcijski ugovor iz change-log paketa (W3.x). Paketi: migration closure dokument + linter gate, data-repair komande sa dry-run i audit tragom, CLI target guard testovi, seed client konsolidacija (`BA-xcut-32`).

**Val 11 (`W11.x`)** — završni gate: (1) pun regression (noćni + dispatch bez `specs`), (2) recovery drill (Redis restart, DB failover, worker restart) sa dokazom, (3) rescore svih 44 audita, (4) acceptance/release zapis u `docs/backend/audits/HANDOFF.md`.

## 10. Acceptance gateovi po valu

| Val | Gate |
| --- | --- |
| **1** | `44 — xcut` **17/17**; migration linter i readiness/rate-limit ugovori izvršni u CI-ju; CLI target guard test; pun Jest zelen |
| **2** | `01–06, 09` **63/63**; cross-module scope parity test (isti akter, ista OU → isto odobrenje kroz users/OU/groups/RBAC); revokacija sesije dokazana kroz najmanje jedan E2E; runovi zeleni |
| **3** | `07, 10, 11, 30, 43` **86/86**; change-log redaction allowlist test; config apply/rollback parity; privacy retention matrica; SIEM delivery/backlog garancija (uz dokumentovanu granicu za vanjski endpoint) |
| **9** | `39–42` **71/71**; alert/recovery runbook dokaz i više-instancni dokaz (ili dokumentovana granica) |
| **8** | `31–38` **148/148**; install wizard E2E (51/52/53) po odluci o resetu baze; directory-sync integration test; Teams/extension contract testovi |
| **10** | migration closure zapis + dry-run/audit dokaz za svaku data-repair komandu |
| **11** | pun zelen regression + recovery drill + rescore + potpisan acceptance |

## 11. Odobrenja i blokade (prije početka paketa)

| Tema | Paket | Šta treba prije početka |
| --- | --- | --- |
| Envelope encryption secreta u postavkama | `W3.24` (`BA-settings-01`) | odobrenje migracije + upravljanje ključem (env/KMS) i plan rotacije |
| Config-versioning lock/CAS | `W3.27` (`BA-config-versioning-04`) | odobrenje migracije (unique/partial index na ACTIVE) + rollout |
| Change-log redakcija/retention | `W3.16` (`BA-clog-05`) | odluka o retention periodu i allowlisti polja |
| Multi-instance dokaz (realtime, Redis revokacija) | `W2.15`, W9 paketi | druga instanca u testnom okruženju ili dokumentovana granica |
| Vanjski SIEM endpoint | `W3.21`–`W3.23` | potrošni endpoint za test; bez njega dokaz je lokalni mock i tako se piše |
| Install wizard E2E (51/52/53) | W8 paketi (`31 — install`) | odluka: reset baze ili `--include-step-markers` |

## 12. Ledger (ažurira se u istom commitu kao paket)

| Paket | Nalaz | Status | Commit / PR | Run ID |
| --- | --- | --- | --- | --- |
| W0.0 | Faza 0 — trijaža dnevnog full CI-ja i popravka speca 12 | **zatvoreno** | `4bdccfc` (spec 12, test-only) | `45376798360` → `45387603494` → `45388019952` → `45391299267` → `45400198567` |
| W1.5 | `BA-xcut-08` — demo CLI: dry-run default, target/confirm/production guard, operator audit | **zatvoreno** | `b213e9b` (kod) | `45413988648` ✓ (prvi pokušaj `45405257580` crven: env-example + integration spec) |
| W1.6 | `BA-xcut-18` — request ID trust policy: 128 znakova, charset, zamjena generisanim UUID-om na ulazu | **zatvoreno** | `4d71f71` (kod + docs) | `45420849606` ✓ (prvi pokušaj) |
| W1.7 | `BA-xcut-20` — centralna log redakcija, exception sanitizer ugovor i skener koji ga čuva | **zatvoreno** | `89b8d35` (kod + docs) | `45451235864` ✓ (prvi pokušaj) |
| W2.9 | `BA-organizational-units-01` — OU control plane: guard + `organizationalUnit.manage` + scope na 6 ruta, drugi target u servisu, suženo stablo | **zatvoreno** | `c9cbc48` (kod + docs) | `45463469776` ✓ (prvi pokušaj `45459606355` crven: stale wiring manifest) |
| W2.10 | `BA-users-01` — users control plane: `user.manage`/`user.security.manage`, user→OU scope lokator, sužena lista, destinacija granta/premještanja | **zatvoreno** | `60f6258` (kod + docs) | `45492790864` ✓ (prvi pokušaj) |
| W2.11 | `BA-organizational-units-02` — dijeljena revizija OU kataloga; bump u transakciji topološkog writea, keš samo uz poklapajuću reviziju, fail-closed na nečitljivu reviziju | **zatvoreno** | `4c25b41` (kod + docs) | `45504527764` ✓ (prvi pokušaj `45503790822` crven: TS2353 u in-memory klijentu) |
| W2.12 | `BA-groups-01` — inventar zavisnosti prije brisanja grupe: 16 relacija razvrstano u block/detach/cascade, 409 sa `blockers[]`, audit `dependencies`, read-only `GET /groups/:groupId/delete-impact` + preview u dijalogu | **zatvoreno** | `354d391` (kod + docs) | `45509708483` ✓ (prvi pokušaj) |
| W2.13 | `BA-groups-03` — fallback cardinality: parcijalni unique index po OU-u, `LAST_FALLBACK_GROUP` (409) za gašenje posljednje oznake, atomska zamjena pod per-OU advisory lockom (uključujući delete i install seed) | **zatvoreno** | `4344b36`+`378f1c1` (kod + docs) | `45558147870` ✓ (prvi pokušaj `45557049318` crven: TS2353 u `groups.service.spec.ts`) |
| W2.11b | perf follow-up na `W2.11` — revizija kataloga OJ u istom statementu kao durable čitanje sesije; 0 dodatnih upita, acceptance nepromijenjen | **zatvoreno** | `f7937fc` | `45605301271` (perf) + `45605301217` (CI) |
| W2.10b | `BA-users-10` (P1, regresija isporuke W2.10) — `import type` + `@Optional()` tiho isključio OU scope liste korisnika; `GET /users` prazan za sve, E2E pao na `EMAIL_CONFLICT` | **zatvoreno** | `a4d6204`+`499c019` (kod + docs) | `45639458079` ✓ (prvi pokušaj `45633604779` crven: baseline fixture findings guarda) |
| W2.14 | `BA-authentication-01` — refresh traži aktivan registry red i poklapanje subjecta; mrtav/tuđi red ⇒ 401 bez tokena i bez `touch`-a, `rememberMe` iz reda | **zatvoreno** | `dc29e55` (kod + testovi + docs) | `45656281822` ✓ + E2E `45656337091` ✓ (`specs=37`, 7/7) + PR #28 `45660699531` ✓ (E2E podskup 27/27) |
| W2.15a | `BA-authentication-09` (P3) — 401 guarda briše mrtav `helpdesk_session` cookie (`Max-Age=0`), samo za cookie pozivaoce; bearer i `403 FORBIDDEN_ORIGIN` netaknuti | **zatvoreno** | `30d4a08`+`53349ed`+`aa81e13` (kod + testovi + docs) | `45673273186`✓ + `45690854305`✓ + E2E `45690854256`✓ (7/7); crveni: `45669474850` (TS2345), E2E `45680384007`/`45681918868`/`45689603505` (test klijent odbacio cookie), `45690239976` (dupliran blok) |
| W2.15 | `BA-authentication-02` — durable cutoff za legacy JWT bez `sid`: `User.tokensInvalidBefore` (+`…ExceptJti`) pišu svi revoke-all putevi, čita isti `findUnique` (0 novih upita); Redis ostaje akcelerator, ne autoritet | **zatvoreno** | `77a0148`+`d2960e0`+`bd1c226` (kod + migracija + docs) | `45700024141` ✓ (crveni: `45695700372` migration sentinel, `45696677032` literalni pin u specu) |
| W2.16 | `BA-authentication-03` — MFA token je trajni atomski single-use claim (`MfaTokenClaim`, PK `jti`: INSERT = claim, `consumedAt` = potrošen, DELETE = oslobođen na odbijen kod); `confirmEnrollment` CAS `updateMany` + recovery set u istoj transakciji; claim prije provjere koda, consume prije sesije | **zatvoreno** | `43bcf2a` (kod + migracija + docs) | `45707676523` ✓ + Perf smoke `45707676445` ✓ + PR #31 `45710816624` ✓ (prvi prolaz: E2E realtime flake uz stack outage, rerun zelen) |
| W2.17 | `BA-authentication-04` — `:sessionId` validacija po šemi: `CuidParamPipe` (`^c[0-9a-z]{19,29}$`, `400 INVALID_ID`) umjesto `ParseUUIDPipe`; vlasništvo netaknuto (`404 SESSION_NOT_FOUND`), pipe spreman za `BA-users-07` | **zatvoreno** | `a82006a`+`37a5b8e` (kod + testovi + docs) | `45761503348` ✓ + `45763497338` ✓ (crveni: E2E spec 15 timeout, pa stack outage — oba rerunom) |
| W2.18 | `BA-authentication-05` — passkey counter kroz CAS: `updateMany({ where: { id, counter } })` uz `count === 1`; gubitnik race-a `401 MFA_INVALID_CODE` bez brisanja faktora, clone put (`PASSKEY_CLONED`) ispred upisa nepromijenjen, counterless (0) i dalje paralelno dozvoljen | **zatvoreno** | `97f4360` (kod + testovi + docs) | `45771967588` ✓ (crveni: E2E spec 15 socket flake, rerun zelen) |
| W2.19 | `BA-authentication-06` — Entra JWKS kroz `entra-jwks-key-resolver.ts`: timeout 5 s (`AbortController`), keš po `jwksUrl` (TTL 24 h, `kid → JWK`), jedan cooldown-om ograničen refresh na nepoznat `kid`, 256 KB cap na dokument, single-flight i stale-on-transport do 7 dana; verifikator drži jedan resolver | **zatvoreno** | `e66d9dd`+`acc2285` (kod + testovi + docs) | `45778720368` ✓ (kod) + `45780736160` ✓ (docs, uključujući `Docs guard`) + Perf smoke `45778720352` ✓/`45780735999` ✓ — bez ijednog reruna |
| W2.20 | `BA-authentication-07` — `prisma generate`/`validate` offline: `scripts/prisma-offline.mjs` daje CLI-ju sentinel umjesto downloada `schema-engine` (binar se za te komande ne koristi), `prisma/engines.lock.json` pinuje engine za migrate put, Jest `globalSetup` generiše klijent na čistom checkoutu, Dockerfile/CI bez mrežne zavisnosti; dokaz sa obrisanim klijentom i mrtvim mirrorom (43 passed / 3 skipped, 372 testa) | **zatvoreno** | `5e0ced9` (kod + testovi + CI koraci) | CI `45787401701` ✓ (svi poslovi, uključujući nova dva koraka) + Perf smoke `45787401067` ✓; docs commit `68dfcaf` run `45790062044`: svi code/docs poslovi ✓, `E2E critical flows` crven u `globalSetup` (`MFA_INVALID_CODE`, 0 izvršenih specova, paralelni `master` run visio u „Run E2E“) — infrastrukturno, dokumentovano u closeoutu; nalaz zatvoren: `813ac8d` (send-test nikad 500 + stabilni razlozi, E2E e-mail opt-in `E2E_ALLOW_EMAIL_SEND`) + `8a3e12c` (docs §CI) — dispatch `45799542900` ✓ (spec 18: 1 passed / 1 skipped, 0 flaky) i push `45799535868` ✓ (svi poslovi) |

| W2.21 | `BA-authentication-08` — clone incident briše **samo** pogođeni passkey: `deleteMany({ where: { id, userId } })` umjesto `{ userId }`, audit `auth.mfa_passkey_clone_detected` sa snapshotom (AAGUID, naziv uređaja, oba brojača, `remainingPasskeys`, fingerprint `sha256(credentialId)[0:16]`, bez credential ID-a) i notifikacija `account.passkeyCloneDetected` (always-on `account.security`, dedupe `passkey-clone:<userId>:<rowId>`); W2.18 CAS netaknut — gubitnik race-a nije clone i ne briše ništa, counter se ne pomjera unazad | **zatvoreno** | `dd2309d` (kod + testovi) + `6c3b484` (docs) | PR #37 `45809614730` ✓ (svi poslovi: `Backend build + test`, `Backend PostgreSQL + Redis integration` — uključuje novi clone integracijski spec, `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` 27/27 bez flakea, `CI gate`) + Perf smoke `45809614466` ✓ — bez reruna; triage dispatch `45809616641` otkazan prije testova (izbjegnut paralelni E2E na dijeljenom stacku) |
| W2.21a | **Plan** — preračunavanje oznaka Vala 2 poslije ranog auth klastera (§1.10 + §4.6): `BA-authentication-04`–`08` izvršeni kao `W2.17`–`W2.21`, njihove planirane oznake `W2.48`–`W2.51`/`W2.63` oslobođene, preostali P1/P2 pomjereni +5 (`W2.22`–`W2.52`), P3 +1 (`W2.53`–`W2.63`), `W2.64`/`W2.65` nepromijenjene — Val 2 ostaje 57 paketa bez rupe i bez duple oznake | **zatvoreno** | `7ffd4ad` (docs-only) | PR #38 `45823597666` ✓ — `Docs guard` + `CI gate`; svi code/E2E poslovi `skipped` jer je izmjena docs-only (workflow ih sam preskače) + k6 smoke `45823597599` ✓ |
| W2.22 | `BA-users-03` — granica pristupa se prekida u istoj transakciji: `cutAccountCredentials` piše `tokensInvalidBefore` (+ briše `exceptJti`), revokuje `UserSession` redove sa razlogom i briše `UserMfa`/recovery/passkey faktore **na transakcionom klijentu pozivaoca**; `updateUser(isActive=false)`, `linkUserDirectoryIdentity` i `unlinkUserDirectoryIdentity` ga zovu unutar svojih transakcija, pa fault u cut-u obara tranziciju (nema 2xx bez durable revoke); `afterCommit` radi Redis akceleraciju, audit `auth.security_transition_applied` i notifikaciju vlasniku; reaktivacija ne oživljava tokene ni faktore | **zatvoreno** | `df69eda` (kod + testovi) + `eacc528` (docs) | PR #39 `45829219995` ✓ — svi poslovi iz prvog pokušaja: `Backend build + test`, `Backend PostgreSQL + Redis integration` (novi boundary integracijski spec), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` 27/27 bez flakea, `CI gate`; k6 smoke `45829219934` ✓ |
| W2.23 | `BA-security-02` — bulk reset blokira **durable prije** registry cleanup-a: po targetu jedna transakcija (`mustChangePassword` kondicionalno → `tokensInvalidBefore = now` + `exceptJti = null` → `UserSession` revokacija sa `admin` razlogom i akterom), tek poslije commita Redis akcelerator za blokirane targete; registry kvar ostavlja račun odmah neupotrebljivim i broji se kao `pendingUsers`, fault bloka vraća **cijeli** target i broji se kao `failedUsers`; `status: COMPLETE|PARTIAL`, `PARTIAL` ⇒ **HTTP 202** (nikad lažni 200), MFA ostaje upisan (prinudna promjena lozinke nije izmjena identiteta); u istom paketu registrovan W2.22 boundary integration spec u izolovani runner (prvi prolaz je našao i popravio dva defekta tog dokaza: lažni notifier uz `prisma.auditLog` tvrdnju, i `recoveryCodes` → `recoveryFactors` jer policy redaktuje ključ) + guard protiv neevidentiranih `users`/`security` integracija | **zatvoreno** | `7a925419` (kod + testovi) + docs commit | PR #40 `45876845930` ✓ — svi poslovi: `Backend build + test`, `Backend PostgreSQL + Redis integration` (prvi prolaz oba registrovana spec-a), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` 27/27 bez flakea, `CI gate`; push run `45876839098` ✓ sa integracijom **skipped** (novi CI ugovor) + Perf smoke `45876845979` ✓ |
| W2.24 | `BA-security-03` — privilegovani auth audit je **durable**: tri prećutna `try/catch` bloka (rate-limits retune, zbirni bulk reset, account-security notifier) zamijenjena su `PrivilegedAuditService`-om nad postojećim transactional outboxom (topic `audit.privileged`, bez nove šeme); namjera se piše **na transakciji pozivaoca** (`recordWithinTransaction`) pa se commit-uje ili nestaje sa promjenom, a dostava commit-uje audit red i `SUCCEEDED` u **jednoj** transakciji (`dispatchOneTransactionally`) ⇒ poslije oporavka **tačno jedan** koreliran zapis; `record` vraća `delivered\|pending\|unavailable` umjesto da proguta grešku, idempotency key (`action:entityId:uuid` ili po runu) kolabira ponovljeni događaj, `health()` + `GET /security/metrics/privileged-audit` (SUPER_ADMIN, `no-store`) i red u „Nadzor“ kartici su alarm, dead letter je log + `replayDeadLetter`; odluka **durable-accept** (akcija se ne obara zbog audita) dokumentovana u closeoutu | **zatvoreno** | `8ec208d4` (kod + testovi) + docs commit | PR #41 `45891193873` ✓ — svi poslovi: `Backend build + test`, `Backend PostgreSQL + Redis integration` (privileged-audit 4/4, outbox 7/7, bulk 3/3, boundary 5/5), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` 27/27 bez flakea, `CI gate`; tri iteracije dokaza (`45883710368`, `45885971738`, `45888362283`) svaka je našla stvarni defekt (vidi closeout 358) |
| W2.25 | `BA-groups-02` (P1) — opozvano članstvo prestaje važiti odmah: `User.authzVersion` je **revizija članstva** i podiže se **unutar** transakcije koja mijenja `group_member` (add/remove/delete), pa commit i revizija ne mogu da se raziđu; verzija ulazi u request scope iz **postojećeg** durable čitanja sesije (`SessionRevocationStore.check`, 0 novih upita), a `loadActorGroupMemberships` servira 30 s snapshot **samo** pod tom revizijom (bez objavljene verzije čita bazu — nikad ne servira neprovjerljiv keš); uklanjanje člana piše i **durable** namjeru (`groups.membership-revoke`, dedupe `group:subject:revision`, 20 pokušaja) na transakciji pozivaoca, a `GroupRoomRevokeDispatcher` je pretvara u novi `kind: 'group'` event na postojećem socket kanalu — svaka instanca izbacuje subject iz `group:<id>` bez diskonekcije sesije (neuspio `leave` ⇒ diskonekcija, fail closed); 30 s sweep ostaje safety net; premise nalaza ispravljene (sweep je već bio 30 s, ne 5 min) | **zatvoreno** | kod + testovi + `359` | PR #42 `45903010971` ✓ — svi poslovi: `Backend build + test`, `Backend PostgreSQL + Redis integration` (18m8s, uključuje novi `group-membership-revoke` spec), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` 27/27 bez flakea, `CI gate`; push run `45903003104` ✓ sa integracijom **skipped** (CI ugovor) + Perf smoke `45903010749` ✓; dva crvena prolaza (`45900096760`, `45901278815`) su našla stvarne defekte (install double bez `User.authzVersion`, dva testa koja su tvrdila zastarjeli snapshot, neizolovan retry test i fake Redis bez `status:'ready'`) — vidi closeout 359 §3 |
| W2.26 | `BA-users-02` (P1) — kreiranje računa je **jedna odluka i jedan commit**: autorizacija i validacija cijelog intenta (`assertCanAssignRole`, rola, OU, e-mail, HIBP lozinka) idu **prije** prvog upisa; račun + hash + rola + namjera dostave + oba audita u **jednoj** transakciji (`createUserRoleWithinTransaction` dijeli pravila sa `assignUserRole`); dostava poslije commita po kanalu određenom prije commita — `ui` vraća tajnu u odgovoru, `email` piše durable namjeru `users.temporary-password-delivery` **bez tajne**, a worker (`maxAttempts=8`) izdaje lozinku, ne pregazi administratorski reset i vraća hash na `null` ako e-mail nije otišao; `user.created` audit bilježi kanal; install wizard prosljeđuje outbox | **zatvoreno** | kod + testovi + `360` | PR #43 `45956935765` ✓ — svi poslovi: `Backend build + test`, `Backend PostgreSQL + Redis integration` (14m3s, uključuje novi `user-provisioning` spec), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` 27/27 bez flakea, `CI gate`; push run `45956928588` ✓ sa integracijom **skipped** (CI ugovor) + Perf smoke `45956935587` ✓; prvi prolaz `45955076835` crven u integraciji i našao dva defekta u dokazu (role audit visi na `UserRole` redu; pad SMTP-a mora biti mock odgovor pošiljaoca, inače worker nikad ne vidi grešku) — vidi closeout 360 §3 |
| W2.27 | `BA-authorization-03` (P2) — read-only režim čita **census ruta**, ne ručnu listu: novi `adminReadOnlyRouteRegistry` popisuje svaku od **74** mutirajuće rute u lockable stablu po handler identitetu (`Controller.method`; 70 `mutation` + 4 `read`), a interceptor je pita iz `ExecutionContext` — nepoznat mutirajući handler unutar modula je **fail-closed** mutacija; `@AdminReadOperation` (44 upotrebe u 11 controllera, 37 inertnih) i lista putanja su **obrisani**, pa je izuzetak samo `kind: 'read'` zapis (4 čista reada: config `previewImport`/`validate`/`shadow`, `policy-packs validate`) pinovan testom; novi guard test poredi census sa centralnim `backend-wiring-manifest.json` (99 controllera / 634 rute) i pada na nekatalogizovanoj mutaciji (`uncatalogized-mutation`), zastarjelom zapisu, promjeni metode/putanje i preseljenju rute u drugi modul, a `service_forms ⊂ service_catalog` nesting je eksplicitno deklarisan; `POST /directory-sync/read` (koji upsertuje OU/users) prestaje biti „read“ | **zatvoreno** | kod + testovi + `361` | PR #44 `45966116686` ✓ — svi poslovi: `Backend build + test`, `Backend PostgreSQL + Redis integration` (14m34s), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` (prvi prolaz crven na `22-accessibility.spec.ts:85` axe nalazu, rerun zelen), `CI gate`; push run `45966094380` ✓ sa integracijom **skipped** (CI ugovor) + Perf smoke `45966116620` ✓ i `45966094338` ✓ |
| W2.28 | `BA-authorization-04` (P2) — Prisma precondition je **zajednička faza**, ne trik Jest-a: `scripts/ensure-generated-prisma.mjs` (brz put kad su artefakti tu; inače offline generate kroz `prisma-offline.mjs`; akciona greška sa `npm run db:generate` umjesto `Cannot find module`) sada hrani `prebuild`, Jest `globalSetup` (unit **i** izolovani integracijski runner) i CLI (`npm run db:ensure-generated`); CI sa mrtvim `PRISMA_ENGINES_MIRROR` briše `src/generated/prisma` pa dokazuje `npm run build` **i** `src/modules/authorization` (29 spec fajlova: 27 unit zelenih + 2 real-DB integracijska u integracijskom poslu), a novi workflow guard test pada ako se taj dokaz ukloni ili presloži iza suiteova; broj compile-blocked suiteova 0 (bilo 10/25) | **zatvoreno** | kod + testovi + `362` | PR #45 `45975684235` ✓ — svi poslovi: `Backend build + test` (6m11s, uključuje nove offline dokaze: obrisan klijent → `npm run build` i 27/27 authorization suiteova), `Backend PostgreSQL + Redis integration` (14m29s), `Frontend build + test`, `Backend container + supply chain` (3m43s, poslije popravke build contexta), `Docs guard`, `E2E critical flows` (9m59s, zelen poslije oporavka dijeljenog stacka), `CI gate`; push run `45975676464` ✓ sa integracijom **skipped** + Perf smoke `45975684055` ✓; prvi prolaz je oborio container posao (prebuild je importovao repo-root guard izvan Docker contexta) — popravka `7cb35592`; E2E je četiri puta padalo na `MFA_INVALID_CODE`/`ECONNREFUSED` dok je i `master` schedule run padао na istom stacku |
| W2.29 | `BA-rbac-01` (P2) — pregled uticaja sada nosi **baseline**: token potpisuje i `baselinePermissionKeys` (obavezan ulaz, normalizovan kao i predloženi skup), pa `PUT` ne dokazuje samo „pregledao sam X" nego i „od kada". `replaceRolePermissions` čita stanje **unutar** transakcije poslije `pg_advisory_xact_lock` i poredi ga sa baselineom **prije** ijednog upisa — razlika ⇒ `PREVIEW_STALE` (409) bez promjene i bez audit reda, a isti read hrani audit `previousPermissionKeys` (stanje koje je upis stvarno zamijenio, ne ono pročitano prije locka); token izdan prije deploya (bez baselinea) traži ponovni pregled. Bez šeme, migracije, DTO-a i frontend izmjene; `Role.revision` kolona odbijena kao skuplja varijanta iste semantike | **zatvoreno** | kod + testovi + `363` | PR #47 `45999085493` ✓ — svi poslovi iz prvog pokušaja: `Backend build + test` (6m3s), `Backend PostgreSQL + Redis integration` (17m51s, uključuje novi `role-permission-preview-cas` spec: sekvencijalni A/B scenarij i paralelni `Promise.allSettled` par ⇒ tačno jedan pobjednik), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` (10m0s), `CI gate`; push run `45999079142` ✓ sa integracijom **skipped** (CI ugovor) + Perf smoke `45999085457` ✓ |
| W2.30 | `BA-rbac-02` (P2) — pregled uticaja je **jednokratan**: token nosi `jti`, server drži `RolePermissionPreviewClaim` (`jti` PK, `roleKey`, `actorUserId?`, `expiresAt`, `consumedAt?`; aditivna migracija `20271202160000`, sentinel podignut), a `replaceRolePermissions` troši pregled atomski **unutar svoje transakcije** (`updateMany` nad `consumedAt IS NULL`) — pa drugi `PUT` istog tokena, uključujući no-op skup koji W2.29 CAS ne hvata, dobija `409 PREVIEW_CONSUMED` bez upisa i bez audit reda, a rollback pregled oslobađa; trim isteklih redova na svakom pregledu, bez schedulera. Frontend dobija `permissions.errorPreviewConsumed` (`bs`/`en`), korisničko uputstvo (in-app + `docs/user-guide`) pravilo „samo jednom" | **zatvoreno** | kod + testovi + migracija + `364` | PR #48 `46009333502` ✓ — svi poslovi: `Backend build + test` (5m40s), `Backend PostgreSQL + Redis integration` (22m6s, migracija + 4 scenarija: baseline CAS, jednokratni claim, dva paralelna `PUT`-a istog tokena, dva paralelna commit-a), `Frontend build + test`, `Backend container + supply chain`, `Docs guard`, `E2E critical flows` (9m51s), `CI gate`; prvi prolaz `46005997535` crven u integraciji **zbog dokaza** (novi scenariji pomjerili apsolutni broj audit redova) — popravka `a805b203`; push run ✓ sa integracijom **skipped** + Perf smoke `46009333616` ✓ |
| W2.31 | `BA-rbac-03` (P2) — pregled uticaja je **scope-aware**: `userRole` se čita sa OU/service identitetom (`organizationalUnit{name,ouPath}`, `service{name}`), a svaki promijenjeni ključ se evaluira **u scopeu assignmenta** (`requireOrganizationalUnitScope`/`requireServiceScope` + ID-evi tog assignmenta) — pa OU/service efekat više nije deny/deny; scope-agnostic ključevi (`oncall.read`/`manage`) evaluiraju se i globalno jer ih evaluator dodjeljuje bez obzira na scope. Uzorak nosi `assignmentId` + `scope` (kind/ime/`ouPath`/`serviceName`), novi `scopeImpacts` broji sve promijenjene odluke po scopeu, UI prikazuje scope i red „Efekat po scopeu"; skeniranje ograničeno na 25 assignmenta, `affectedUserCount` netaknut (`BA-rbac-06`) | **zatvoreno** | kod + testovi + `365` | PR #49 `46024298120` ✓ — svi poslovi: `Backend build + test` (6m35s), `Backend PostgreSQL + Redis integration` (14m42s, uključuje novi `role-permission-preview-scope` spec sa tri fixture korisnika), `Frontend build + test` (3m26s, `tsc -b` + vitest + bundle budžeti), `Backend container + supply chain`, `Docs guard`, `E2E critical flows` (11m15s), `CI gate`; prvi prolaz `46017114945` crven u frontend poslu (prettier, pa `tsc -b` crash na proslijeđenom `t`) — popravke `ab74fe06` i `e20adb3c`; push run ✓ + Perf smoke `46024297805` ✓ |
| W2.32 | `BA-rbac-05` (P2) — invalidacija nosilaca role je **dio commita**: `replaceRolePermissions` unutar svoje transakcije bumpuje `User.authzVersion` za sve jedinstvene nosioce i vraća `{userId, authzVersion}`, pa `PrincipalContextLoader` odbija keširani payload starije verzije čak i kad Redis nikad ne primi poruku; post-commit korak samo pomjera pointer na komitovanu verziju i objavljuje socket invalidaciju (bez drugog bumpa, kao W2.25), a namjera invalidacije je durable `OutboxMessage` red (`cache.invalidate.authz.role-holders`, revision = najviša komitovana verzija) zakazan u istoj transakciji i isporučen kroz novi `RoleHoldersInvalidationDispatcher` (retry/dead-letter, nosioci se čitaju pri dostavi). Nema migracije, `PUT` ugovor nepromijenjen | **zatvoreno** | kod + testovi + `366` | PR #50 `46041324568` ✓ — svi poslovi: `Backend build + test` (4m23s, uključuje traceability guard), `Backend PostgreSQL + Redis integration` (21m54s, uključuje novi `role-holders-invalidation` spec), `Frontend build + test` (3m37s), `Backend container + supply chain` (3m43s), `Docs guard` (13s), `E2E critical flows` (10m14s), `CI gate`; prva dva prolaza crvena (master plan nije bio u commitu, pa integracioni preview bez DB loadera; Syft install flake u container poslu) — popravke `40e8893e` i `2d8c9315`; push run ✓ + Perf smoke `46041325817` ✓ |
| W2.33 | `BA-rbac-06` (P3) — pregled uticaja broji **osobe**, ne dodjele: `affectedUserCount` kroz `userRole.groupBy({ by: ['userId'] })`, stari broj redova zadržan kao novo polje `affectedAssignmentCount`; skeniranje ograničeno po osobama (`previewUserLimit = 25`, prozor 250 redova, zadržane sve dodjele tih osoba), uzorci deduplicirani po osobi (`sampledUserIds`) dok `scopeImpacts` i dalje broji svaku promijenjenu odluku po dodjeli; panel prikazuje „N dodjela za M različitih korisnika“ kada se brojke razlikuju, korisnički vodič ažuriran. Bez migracije, `PUT` ugovor nepromijenjen | **zatvoreno** | kod + testovi + `367` | PR #51 `46050739709` ✓ — svi poslovi: `Backend build + test` (6m55s), `Backend PostgreSQL + Redis integration` (22m58s, uključuje novi `role-permission-preview-distinct-users` spec), `Frontend build + test` (3m39s), `Backend container + supply chain` (4m32s poslije rerun-a — Syft install flake), `Docs guard` (18s), `E2E critical flows` (9m29s), `CI gate`; push run ✓ + Perf smoke `46050739742` ✓ |
| W2.34 | `BA-rbac-07` (P3) — DTO ima **limite vezane za katalog**: `permissionKeys` na oba DTO-a dobija `ArrayMaxSize(permissionCatalogEntries.length)` (72, granica se pomjera sa katalogom) i `MaxLength(120, { each: true })`, `previewToken` `MaxLength(32 768)` (iznad najgoreg slučaja `base64url(payload).hmac` sa punim katalogom na obje strane ≈ 24 kB); `reason` ostaje 500, globalni `512kb` body limit ostaje vanjski sloj. Prekoračenje je sada kontrolisan `400` kroz globalni `createGlobalValidationPipe()` **prije** kontrolera i servisa. Bez migracije, bez promjene UI-ja | **zatvoreno** | kod + testovi + `368` | PR #52 `46061230132` ✓ — svi poslovi: `Backend build + test` (5m30s, uključuje 8 novih DTO testova), `Backend PostgreSQL + Redis integration` (14m45s), `Frontend build + test` (3m47s), `Backend container + supply chain` (3m17s), `Docs guard` (11s), `E2E critical flows` (9m46s poslije rerun-a — prvi prolaz je bio stack outage, ne regresija), `CI gate`; push run ✓ + Perf smoke `46061230215` ✓ |
| W2.35 | `BA-rbac-08` (P3) — seeder traži **potvrdu plana**: `computeSeedPlanFingerprint` daje `sha256` nad onim što bi apply uradio (role, `roleCreated`, sortirani `addedPermissionKeys`), pa CLI ima tri načina rada — `--dry-run` ispiše plan i fingerprint bez upisa, `--confirm=<hash>` primijeni **tačno** pregledani plan (drugi hash ⇒ odbija), `--restore-defaults` svjesno vraća defaulte; bez flaga run izlazi sa kodom 2 i nula upisa, a audit `rolePermissionReplace` sada nosi `intent` i `planFingerprint` (allowlist proširen, verzija 1). Install tok nepromijenjen (tamo su defaulti autoritativni). Bez migracije, bez frontend izmjene | **zatvoreno** | kod + testovi + `369` | push run `46068933840` ✓ — `Backend build + test` (6m41s), `Frontend build + test` (4m38s), `Backend container + supply chain` (3m50s), `Docs guard` (9s), `CI gate`; integracija i E2E su push ugovorom `skipped`, pa ih nosi `pull_request` run PR #53 (uključuje novi real-DB shard i smoke) |
| W2.36 | `BA-organizational-units-06` (P2) — tree read ima **dva oblika** koje bira server: nosilac `organizationalUnit.manage` dobija nepromijenjenu admin projekciju (i dalje filtriranu na scope, W2.9), a USER/AGENT/servisni račun/pozivalac bez identiteta dobija `{id, name, type, children}`. Ograničenje je **projekcija**: `getOrganizationalUnitSelectionTree` traži od Prisma-e tačno `{id,name,type,parentId}` (`ouPath` samo u `orderBy`), pa DN, putanja, company/department i timestampovi nisu pročitani — novo polje na modelu ne može iscuriti kroz rutu. Dogovorena politika: neprivilegovani i dalje vidi cijelu topologiju (filteri i „origin unit” su poslovni tok), skriva se opis jedinice. Frontend: privilegovane kolone su opcione, tree item/detalji padaju na labelu, `flattenOriginUnitOptions` na `name`, `matchCatalogEntry` bez putanje vraća `missing` | **zatvoreno** | kod + testovi + `371` | lokalno `organizational-units/` **16 suite / 83 testa**, frontend **65 fajlova / 265 testova**, `tsc -b` zelen; PR run vidi tabelu izvršenja |
| W2.36b | *(runtime bug uz `W2.36`, nije BA nalaz)* — odbijanje izmjene **SuperAdmin matrice** više nije lažni `403`: `mapRbacError` mapira `SYSTEM_ROLE_PERMISSIONS_IMMUTABLE` u **409** sa svojim kodom (runtime SuperAdmin ionako ima cijeli katalog; `SUPER_ADMIN_ALLOWED` ide prije dodjela), panel za tu rolu prikazuje traku „matrica je nepromjenjiva", prekidači i „Pregled uticaja" su `disabled`, a matrica se renderuje kao runtime istina (puni katalog uključen) umjesto zaostalih seed redova; obične role zadržavaju tok pregled→potvrda→snimanje | **zatvoreno** | kod + testovi + `372` | backend `rbac/`+`authorization/` **36 suite / 199 testa**, frontend `rbac` **3 fajla / 8 testova**, `tsc -b`/`eslint`/`prettier` čisti; guard **698 / 365 zatvoreno / 333 otvoreno** |
| W2.36c | *(runtime bug + UX uz `W2.36`, nije BA nalaz)* — dodavanje OU je **jednoznačno i atomsko**: nova ruta `POST …/manual-catalog/organizational-units/from-tree` prima samo `displayName` + **tree** `parentOrganizationalUnitId` + `type` (DN i `parentExternalId` nisu polja; whitelist pipe odbija tijelo koje ih pošalje), server izvodi `ouPath`/DN iz stabla, odbija `INVALID_NAME`/`DUPLICATE_PATH`/`DUPLICATE_DISTINGUISHED_NAME`/`PARENT_NOT_FOUND`/`DIRECTORY_NAMESPACE_UNKNOWN` prije upisa i u **jednoj transakciji** piše OU red + OU audit + katalog red + katalog audit (usvajajući parent u katalog). Forma bira parent **iz stabla**, DN prikazuje, ime validira dok se kuca pa `Sačuvaj` ostaje zatvoren; greške se vide iznad stabla i u formi. `manual_catalog` čitanje više ne mjeri AD baznim DN-om (LDAPS pravila netaknuta), a `seedManualDirectoryCatalog` ogleda postojeće stablo umjesto `example.com` uzoraka | **zatvoreno** | kod + testovi + `373` | backend `directory-sync/`+`organizational-units/`+`audit` **74 suite / 390 testa**, frontend **21 fajl / 64 testa**, `tsc -b`/`eslint`/`prettier`/`i18n:check` (9.424 ključa)/docs guard zeleni; guard **698 / 365 zatvoreno / 333 otvoreno** |
| W2.37 | `BA-organizational-units-07` — DN ugovor je jedan RFC 4514 čitač/pisač: novi `backend/src/common/ldap/rfc4514-distinguished-name.ts` (escapes, `\C4\8D` bajt-escape, quoted, `#hexstring`, multi-valued RDN, UTF-8) daje kanonski oblik za pohranu i **jedan case-folded usporedni ključ** koji dijele manual i sync tok; oba normalizatora, `ldaps/distinguished-name.ts`, `is-descendant`/`is-forest-root`/`within-base`, descendant rewrite (s provjerom dužine **poslije**) i sve gradnje DN-a (tree create, manual catalog path/root, install seed) idu kroz njega. Dokumentovan subset: `/` u vrijednosti, prazna vrijednost, tip van `OU/DC/CN/O`, >1024 znaka i nepoznat escape ostaju odbijeni s istim kodovima; `#hexstring` se ne dekodira | **zatvoreno** | kod + testovi + `374` | `common/ldap` **9**, `organizational-units/distinguished-name-contract` **12**, `directory-sync/directory-name-contract` **5**, scope +1, ldaps +1; `directory-sync|organizational-units|install|assets|authorization|common/ldap` **154 suite / 831 test**, `nest build`/`eslint` zeleni; guard **698 / 366 zatvoreno / 332 otvoreno** |
| W2.37b | *(runtime bug + UX uz `W2.36c`, nije BA nalaz)* — brisanje OU više ne zavisi od kataloga: UI zove `DELETE /organizational-units/:id`, a backend u **jednoj transakciji** briše OJ red, **kataloški mirror red** (putanja/podgrana/DN) i piše oba audita; preflight dobija `directoryChildren`/`directoryUsers`/`directoryGroups`. `DirectorySyncCard`, `handleSaved` i `asset-directory-sync-card` prikazuju `t(directorySyncErrorKey(error))` umjesto backendove engleske rečenice, `KNOWN_CODES` dobija `INVALID_SCOPE` (+ bs/en prijevod), a isključeno čitanje dobija hint. Novi guard `check-api-error-i18n.mjs` traži da svaki backend kod ima frontend ključ i prijevod u bs+en i da directory površine ne čitaju `.message` | **zatvoreno** | kod + testovi + `375` | `delete-organizational-unit.mirror` **4**, hook **3**, guard test **6**; backend `organizational-units|directory-sync` **44 / 226**, frontend `tsc -b`/`eslint`/`prettier`/`vitest` 67, `i18n:check` + `check-api-error-i18n` zeleni; guard **698 / 366 / 332** |
| W2.37c | *(runtime defekti + hardening uz `W2.36c`/`W2.37b`, nije BA nalaz)* — **brisanje grupe** je padalo na `AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies` (registar je dozvoljavao samo `before`, a `W2.12` payload piše `before`+`dependencies`) jer su svi testovi mock-ali `recordGroupChange`; allowlista proširena i dodat `delete-group.audit-policy.spec.ts` koji izvršava **stvarni** `prepareAuditEntry`. **Izmjena OU** je i dalje bila na kataloškoj ruti („Ova OU nije u manual-only katalogu“) i nije usklađivala mirror: dijalog sada PATCH-uje `/organizational-units/:id` sa `name`/`parentId`/`type`, server **izvodi DN** (parent DN ili `DC=` namespace iz stabla; `DIRECTORY_NAMESPACE_UNKNOWN` kad ga nema) i u **istoj transakciji** prepisuje mirror redove podgrane, ažurira sopstveni red ili ga **usvaja** (`directoryCatalogUnitCreated/Updated`, `source: organizational_units`). Kataloška forma za OU i `resolveCatalogEntry` su uklonjeni; greške izmjene su prevedene po kodu | **zatvoreno** | kod + testovi + `376` | `delete-group.audit-policy` **1**, `update-organizational-unit.mirror` **5**, `organizational-unit-tree-edit-form` **6**, hook **+2**; backend `organizational-units` **19/104**, frontend `vitest` **1.937**, `tsc -b`/`eslint`/`i18n:check`/`check-api-error-i18n` zeleni; guard **698 / 366 / 332** |
| W2.38 | *(hardening uz `W2.37c`, nije BA nalaz)* — četiri kapije koje su propustile dva defekta kroz zeleni CI, bez promjene runtime koda. (1) `test-support/audit-writer-double.ts` + **71** konvertovan spek: mock audit pisca poziva **stvarni** pisac nad lažnim tx klijentom, pa se u svakom testu izvršavaju registar akcija, allowlista metadata, scope i hash lanac; guard `check-audit-policy-mocks` (**+8**) zabranjuje goli mock i `mockReset`/`mockResolvedValue`/`mockImplementation` bez delegiranja — vraćanje stare allowliste sada obara **4** speka grupa istom greškom. (2) `check-route-test-coverage` (**+9**) mjeri **350** mutirajućih ruta: **137 pokriveno**, **213** u baseline-u koji smije samo da se smanjuje, uz `criticalRoutes` koje baseline ne pokriva. (3) `e2e/tests/63-groups-ou-lifecycle.spec.ts` tvrdi **uspjeh** (`DELETE /groups/:id` **204** (pa nije u listi), `PATCH /organizational-units/:id` sa `{name}`, `POST …/from-tree` sa mirrorom, `DELETE` OU sa `{warnings}` i `unitIsInTree = false`), a `e2e-spec-selection` mapira `groups`/`organizational-units`/`directory-sync`/`audit-log` na `63`, uz `alwaysRunSpecs = ['63']` u fallbacku (**14/14**). (4) `test-support/catalog-mirror-invariant.ts` (**7**) tvrdi da katalog prati stablo i koristi se u create/update/delete lifecycle spekovima | **zatvoreno** | kod + testovi + `377` | `catalog-mirror-invariant` **7**, `update-organizational-unit.mirror` **5**, `delete-organizational-unit.mirror` **5**, `create-organizational-unit-from-tree` **8**; guardovi `check-audit-policy-mocks` OK, `check-route-test-coverage` **137/350** (baseline **213**), `e2e-spec-selection` **14/14**; backend **1.013 suite / 6.087 testova** zeleno (modul po modul; `organizational-units` **19/105**, `catalog-mirror-invariant` **7**, `create-organizational-unit-from-tree` **8**); CI [`46213002015`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46213002015) **success** — 9 poslova zelenih, E2E **28/28** (27 smoke/RBAC + `63-groups-ou-lifecycle`) |
| W2.39 | `BA-groups-04` — `addMember` je učitavao korisnika sa `select: { id: true }`, pa je neaktivan, direktorijski deaktiviran ili anonimizovan račun mogao dobiti **latentni grant**: red u `group_member` stoji, a prava se pojave samom reaktivacijom (koju radi direktorijska sinhronizacija, bez nove membership odluke). Novo pravilo u `group-member-eligibility.ts` vraća `anonymized` > `directory_deactivated` > `inactive` i **fail-closed** je za red bez `isActive: true`; provjerava se dvaput — prije transakcije (409 bez ijednog upisa) i **unutar** nje na redu koji `UPDATE` `authzVersion`-a upravo vraća (deaktivacija i članstvo se svađaju oko istog `User` reda, pa TOCTOU pada u rollback). Novi kod `USER_NOT_ELIGIBLE` (**409**, `details.reason`) sa bs/en prevodom; odbijeno je „suspendovano članstvo" jer bi tražilo novo stanje, migraciju i reviziju svih čitača članstva. Nema migracije | **zatvoreno** | kod + testovi + `378` | `group-member-eligibility` **11**, `groups` **12 suite / 67**, `groups|users|authorization|audit-log` **90 suite / 419**; frontend `lib/groups` **4 fajla / 11**; route coverage **142/350**, baseline **213 → 208** (nova E2E + precizniji detektor), `i18n:check` i docs guardovi zeleni; guard **698 / 367 zatvoreno / 331 otvoreno** |
| W2.40 | `BA-groups-05` — `PATCH /groups/:id` je slobodno gasio `isProblemGroup`/`isCabGroup`, a to nisu oznake nego **prekidači modula**: `isProblemGroup` drži problem modul, ručnu dodjelu i prijem handoff-a, `isCabGroup` drži modul promjena, kreiranje sa CAB-om i pravo glasa. Gašenje je zato moglo ostaviti živ problem/promjenu vezanu za grupu koja više nije eligible i ugasiti **posljednju** grupu te vrste (modul se sam isključi). Novo `group-flag-lifecycle.ts`: čista odluka `groupFlagBlockers` (`openProblems`/`pendingHandoffs`/`openChanges`, pa `lastProblemGroup`/`lastCabGroup`), brojanje samo relacija date oznake, i `assertGroupFlagCanBeCleared` → **409 `FLAG_IN_USE`** sa `blockers` i `details.flag`; „aktivan“ je jedan pojam (`terminalProblemStatuses`/`terminalChangeStatuses` iz `groups.constants`, dijele ih inventar brisanja i ovaj preflight). Provjera ide unutar transakcije, samo kad se oznaka stvarno gasi, pod novim per-grupa `withGroupFlagLock` (`pg_advisory_xact_lock`, ključ `group-flag:<id>`) — bez njega dvije istovremene izmjene mogu obje ugasiti oznaku. Nema migracije | **zatvoreno** | kod + testovi + `379` | `group-flag-lifecycle` **15**, `groups` **14 suite / 93**, `groups|problems|changes|authorization|audit-log` **138 suite / 854**; frontend `lib/groups` **4 / 12**; E2E spec `30` (409 kroz HTTP), route coverage **142/350** bez promjene baseline-a; guard **698 / 368 zatvoreno / 330 otvoreno** |
| W2.41 | `BA-groups-06` — tri read-before-write mjesta (key generator, provjera članstva, čitanje pa izmjena/brisanje) gubila su trku na unique indeksu, a `mapGroupsError` je propuštao nepoznate Prisma greške — pa je drugi zahtjev dobijao **500** i klijent nije znao da li je posao obavljen. Novi `prisma-group-error.ts` prevodi **samo** `Group_key_key` → `DUPLICATE_KEY` (409), `GroupMember_groupId_userId_key` → `MEMBER_ALREADY_EXISTS` (409), `Group_fallback_per_organizational_unit_key` → `FALLBACK_CONFLICT` (409) i `P2025` po modelu (`GroupMember` → `MEMBER_NOT_FOUND`, `Group` → `NOT_FOUND`, oba 404); sve ostalo ostaje neprevedeno da se prava greška ne maskira u „već postoji“. `createGroup` uz to ponavlja cijelu transakciju (do 3 puta) kad izgubi baš key trku — svaki pokušaj preračuna slug, drugi vidi commit-ovan red i uzima `-2`, pa je ishod 2xx, a audit je jedan jer se piše unutar transakcije koja se ponavlja. Uz to: `mapGroupsError` je `details` rasprostirao na vrh tijela, a `formatErrorResponse` propušta samo `{ code, message, details, requestId }` — pa `reason`/`flag`/`blockers` nikad nisu stigli klijentu (uhvatio E2E spec `38` u prvom CI prolazu); sada su svi u `details`, kao kod organizacionih jedinica. Nema migracije | **zatvoreno** | kod + testovi + `380` | `prisma-group-error` **11**, `create-group-key-retry` **4**, `map-groups-error` **5**, `groups` **17 suite / 116** + Postgres integracija **3** (4 paralelna create, 2 paralelna add, 2 paralelna remove — bez neobrađenog Prisma koda), `groups|users|authorization|audit-log` **94 suite / 457**; E2E specovi `38`/`30` čitaju detalj kroz `readErrorDetail` (zajednički stack se deploya iz `master`-a); route coverage **142/350** bez promjene baseline-a; guard **698 / 369 zatvoreno / 329 otvoreno** |
| W2.42 | `BA-groups-07` — `assertGroupDeletable` je brojao aktivne tikete unutar transakcije, ali `count` ne zaključava **buduće** assignmente, a `Ticket.assignedGroupId` je `onDelete: SetNull` — pa je brisanje moglo pročitati nulu, primiti paralelni assignment i proći, ostavljajući tiket **tiho** bez grupe. Novi `lock-group-for-delete.ts` uzima `SELECT "id" FROM "Group" … FOR UPDATE` unutar iste transakcije i prije inventara; pošto PostgreSQL pri FK upisu djeteta uzima `FOR KEY SHARE` na redu roditelja, assignment koji je već upisao tiket drži lock (brisanje čeka, pa poslije ponovnog inventara vidi tiket → **409 `HAS_DEPENDENCIES`**), a assignment koji krene poslije lock-a čeka nas i pada na FK provjeri. Lock ide unutar `withGroupFallbackLock` (OJ advisory → red), istim redoslijedom kao `updateGroup`; grupa koja nestane prije lock-a vraća `404 NOT_FOUND`, a grupa se poslije lock-a čita ponovo (audit `before`/`impact` opisuju stvarno obrisano stanje). Druga strana trke: `P2003` na `assignedGroupId` se prevodi u `404 HANDLER_GROUP_NOT_FOUND` (novi `ticket-group-reference-error.ts`), jer bi inače stigao `409 RESOURCE_IN_USE` — poruka o brisanju onome ko kreira tiket. Nema migracije | **zatvoreno** | kod + testovi + `381` | `groups.service.spec` **20** (3 nova: lock prije `count` kroz `invocationCallOrder`, assignment commit-ovan dok delete čeka, grupa nestala prije lock-a), `ticket-group-reference-error.spec` **5**, Postgres integracija `group-delete-assignment-race` **2** (oba smjera, sa finalnim stanjem u bazi); `groups|tickets|authorization|audit-log` **190 suite / 1053**; route coverage **142/350** bez promjene baseline-a; guard **698 / 370 zatvoreno / 328 otvoreno** |
| W2.43 | `BA-groups-08` — članstvo je bilo commitovano, a obavijest o tome „best effort“: `PrincipalContextInvalidator` je bio `@Optional()`, `invalidateUsers` je gutaо cijelu batch grešku i zvao se poslije commita, a kod brisanja grupe je bump `authzVersion`-a bio dio tog istog gayenog poziva — pad između commita i obavijesti ostavljao je članove sa važećim keširanim kontekstom uz membership koji više ne postoji. Sada add/remove/delete u **istoj transakciji** bumpaju `authzVersion` i zakažu `cache.invalidate.authz.group-membership` poruku po subjektu (`key = user:<id>`, `revision` = commitovana verzija; dedupe pokriva i re-add → remove slijed), a bump kod brisanja je preseljen u transakciju brisanja. Obavezni `GroupMembershipInvalidationDispatcher` drenira namespace i koristi novi strogi `publishCommittedUserInvalidation`: Redis nije spreman → baca, pa outbox pamti `attempts`/`lastError`/`nextAttemptAt` i na kraju `DEAD_LETTER` (vidljiv signal; nečitljiv ključ dead-letteruje odmah, obrisan korisnik se preskače). Verzija se čita na dostavi, ne vjeruje se payloadu. Nema migracije | **zatvoreno** | kod + testovi + `382` | `group-membership-invalidation` **7**, dispatcher **5**, `principal-context-invalidator.committed-publish` **4**, `groups.service.spec` **23**, Postgres integracija **3** (poruka uz grant sa tačnom verzijom, odbijena promjena bez poruke, neuspjela dostava → `PENDING` pa `DEAD_LETTER`); `groups|rbac|authorization|audit-log|websocket|principal-context|cache-invalidation|outbox` **109 suite / 628**; `app.module`/`worker.module` kompajliraju obavezni dispatcher; route coverage **142/350** bez promjene baseline-a; guard **698 / 371 zatvoreno / 327 otvoreno** |
| W2.44 | `BA-users-06` — grant/revoke/deaktivacija su commitovali red, a `authzVersion` je bumpan **poslije** commita u `@Optional()` invalidatoru koji guta greške, bez outboxa: pad između commita i poziva ostavljao je stari grant dohvatljivim do TTL-a dok je API već vratio 2xx. Sada `assignUserRole`, `removeUserRole`, `updateUser` (deaktivacija/premještaj) i `deleteUser` bumpaju verziju **u svojoj transakciji** i zakažu `cache.invalidate.authz.user` poruku po računu; kod brisanja bump ide prije `DELETE`-a, a dispečer tada publishuje `null` (skida pokazivač). Obavezni `UserPrincipalInvalidationDispatcher` koristi strogi `publishCommittedUserInvalidation`: Redis nedostupan → retry, na kraju `DEAD_LETTER`. Verzija se čita na dostavi. Nema migracije | **zatvoreno** | kod + testovi + `383` | `user-principal-invalidation` **5**, dispatcher **5**, `users` **31 suite / 152 testa**; `app.module`/`worker.module` kompajliraju obavezni dispečer; route coverage **142/350** bez promjene baseline-a; guard **698 / 372 zatvoreno / 326 otvoreno** |
| W2.45 | `BA-users-07` — `User.id` je `@default(cuid())`, ali je pet ruta `:userId` parsiralo kao **UUID** (`/users/:userId/security`, `…/sessions/revoke-all`, `…/mfa/reset`, `GET`/`DELETE …/notification-preferences`), pa je svaki id koji API sam vrati dobijao `400` **prije** `OuAccessGuard`-a i provjere vlasništva — admin nije mogao pregledati sigurnost računa, prekinuti sesije ni resetovati MFA. Sve pet ruta sada koriste `CuidParamPipe('userId')` (bounded `^c[0-9a-z]{19,29}$`, stabilan `400 INVALID_ID`, imenovan parametar), bez novog pipe-a; `user-id-param.contract.spec.ts` čita `ROUTE_ARGS_METADATA` svake rute i pada ako se `ParseUUIDPipe` vrati. Nema migracije | **zatvoreno** | kod + testovi + `384` | `user-id-param.contract` **8**, `users|notifications|validation|authentication` **130 suite / 844**; `nest build`/ESLint/`wiring:check` (99/635) i `check-api-error-i18n` zeleni; route coverage **142/350** bez promjene baseline-a; guard **698 / 373 zatvoreno / 325 otvoreno** |
| W2.46 | `BA-users-08` — preflight brisanja računa pitao je samo „ima li otvorenih tiketa“, a `User` učestvuje u **sedam** `Restrict` relacija (`Ticket.requesterId`, `TicketTimeLog.userId`, `TicketAttachment.uploadedByUserId`, `TicketCsat.submittedByUserId`, `TicketConfidentialGrant.grantedByUserId`, `ProblemResolutionRun.actorUserId`, `BreakGlassEvent.actorUserId`), pa je historijski račun padao na sirovom `P2003` (500) unutar transakcije, poslije audit zapisa. Novi `user-delete-dependencies.ts` je jedini inventar (lista relacija, `userDeleteBlockers`, `_count` select koji hrani isti `findUnique`); `deleteUser` zadržava `HAS_OPEN_TICKETS` za otvorene tikete, a ostalo vraća **`409 DELETE_RESTRICTED`** sa `details.blockers` prije ijednog upisa. `Ticket.requesterId` se broji odvojenim upitom (isti `_count` ključ već nosi filtrirani broj otvorenih tiketa). `UsersError` nosi `details`, `mapUsersError` ih stavlja pod `details`; schema-drift test čita `prisma/schema/*.prisma` i obara build ako se doda nova restriktivna relacija. Nema migracije | **zatvoreno** | kod + testovi + `385` | `user-delete-dependencies` **10**, `delete-user.spec` **13**, `map-users-error.spec` **5**, `users` **31 suite / 170**; `nest build`/ESLint/`wiring:check` (99/635) i `check-api-error-i18n`/`check-audit-policy-mocks` zeleni; route coverage **142/350** bez promjene baseline-a; guard **698 / 374 zatvoreno / 324 otvoreno** || W2.47 | `BA-users-09` — zapis `user.deleted` nosio je `before.displayName` i `before.email`. Generički sanitizer audita ih je pretvarao u `[PSEUDONYMIZED]`, pa plaintext nije dolazio u lanac, ali je zapis izgubio svaku forenzičku vrijednost (dva brisanja izgledaju identično), brisanje je predavalo identifikatore sanitizeru kao **jedinu** odbranu, a metadata nije nosila retention/redaction ugovor ni vezu sa privacy workflowom. Novi `user-delete-audit.ts` gradi `metadata` kao `{ before: { isActive, isLocalOnly, organizationalUnitId }, subject: { fingerprint, scheme }, retention: { category, directIdentifiers, legalBasis, redaction } }`: fingerprint je `HMAC-SHA256(PRIVACY_TOMBSTONE_KEY, "email:<lower>")`, tj. **isti izraz koji privacy modul upisuje kao tombstone**, pa je zapis pronalaziv iz zahtjeva za brisanje bez ijednog plaintext identifikatora (bez ključa fallback je `sha256:user-id`, nikad plaintext). `deleteUser` više ne čita `displayName`, a `email` koristi samo kao ulaz u HMAC. Allowlista akcije je verzionisana na **v2** (`before`, `retention`, `subject`); `redactAuditForSubject` prima `fingerprints`, skenira `metadata::text LIKE ANY(...)` i red sa fingerprintom markira `redactedAt` i kad scrubber nema šta zamijeniti, a `anonymization.service` računa tombstone-ove prije redakcije. Nema migracije | **zatvoreno** | kod + testovi + `386` | `user-delete-audit` **6**, `delete-user.spec` **14**, `audit-redaction.fingerprint` **3**, `users` **35 suite / 178** (2 preskočena), `users|privacy|audit-log` **80 suite / 397**; `nest build`/ESLint zeleni; route coverage **142/350** bez promjene baseline-a || W2.48 | `BA-security-04` — oba identity DTO-a primala su `purpose` kao proizvoljan trimovan string do 64 znaka, a `IdentityPasskeyService` je pod tim ključem ostavljao challenge (`webauthn:step:<session>:<purpose>`) i marker (`webauthn:step-ok:…`). Marker je bio vezan za sesiju i namjenu, ali je **namjenu birao klijent**: privilegovane namjene (`bulk-password-reset`, `rate-limits-change`) troše `SUPER_ADMIN` rute, a marker se mogao mintovati bez provjere role — capability je važio onog trenutka kad akter dobije rolu, bez nove potvrde. Novi `step-up-purposes.ts` je zatvoren registar (namjena → role koje traži akcija koja je troši), a `StepUpPurposeService.resolveForSubject` provjerava registar **i** role prije ijednog Redis upisa: **`400 STEP_UP_PURPOSE_UNKNOWN`**, **`403 STEP_UP_PURPOSE_FORBIDDEN`**. `IdentityPasskeyService.start/verify` odbijaju neregistrovanu namjenu, `consumeFreshConfirmation` za nju vraća `false`, `StepUpPolicyService` prima `StepUpPurpose` (tip + runtime), a potrošači i privacy confirmer čitaju registar umjesto literala; test čita `frontend/src/services/security-api.ts` i poredi skupove. Nema migracije, Redis format ključa je isti | **zatvoreno** | kod + testovi + `387` | `step-up-purposes` **4**, `step-up-purpose.service` **5**, `security-identity.controller` **5**, `identity-passkey`/`step-up-policy` +1 svaki, `security` **13 suite / 104** (2 integracione preskočene), `privacy|authentication|app.module|worker.module` **72 suite / 528**; `nest build`/ESLint zeleni; route coverage **142/350** bez promjene baseline-a || W2.49 | `BA-security-05` — marker je bio `sha256("passkey-step-up:<credentialRowId>")`, a `consumeFreshConfirmation` je pitao samo postoji li ključ, pa uklonjen passkey, promijenjena rola ni deaktiviran račun nisu imali uticaja do isteka TTL-a (2 min): potvrda je nadživjela odluku na kojoj je nastala. Marker je sada verzionisan zapis `{ v, subjectId, credentialRowId, authzVersion, issuedAt }` (`step-up-marker.ts`); `verify` upisuje aktuelni `User.authzVersion` (i odbija neaktivan račun), a `consumeFreshConfirmation(sessionId, purpose, subjectId)` atomski konzumira ključ i poredi zapis sa **aktuelnim** stanjem: subjekt aktivan, `authzVersion` nepromijenjen, credential red postoji i pripada subjektu, marker izdat za tog subjekta. `false` = nema dokaza (fallback na TOTP), a greška zavisnosti se propagira i `StepUpPolicyService` je odbija — dvosmislena potrošnja ne pada tiho na drugi faktor. Stari hash marker je nevažeći (`parse` ga odbija), pa rolling restart ne produžava dokaz. Nema migracije | **zatvoreno** | kod + testovi + `388` | `step-up-marker` **4**, `identity-passkey.service` **12**, `step-up-policy.service` **6**, `security-rate-limits`/`bulk-password-reset` **24**, `security|privacy|authentication` **84 suite / 636** (43 preskočena); `nest build`/ESLint/`wiring:check` (99/635) zeleni; route coverage **142/350** bez promjene baseline-a || W2.50 | `BA-security-06` — `listEligibleUsers` je `SUPER_ADMIN` filtrirao **u memoriji**, a `blockWithinTransaction` je pitao samo `{ id, mustChangePassword: false }` (pa bezuslovni cutoff i opoziv sesija), pa je račun koji je između liste i transakcije dobio `SUPER_ADMIN`, ušao u direktorij, deaktiviran ili anonimiziran i dalje bio označen i njegove sesije opozvane. Novi `bulk-reset-eligibility.ts` drži jedan uslov: čitanje ga koristi u `findMany`, transakcija zaključava red (`SELECT "id" … FOR UPDATE`) i **ponavlja** uslov `findFirst`-om prije ijednog upisa, a upisi nose skalarni dio istog uslova (`UPDATE` sam odbija promijenjen red). Preskočeni račun ulazi u novi brojač **`skippedUsers`** (preskok nije `PARTIAL` — ništa ne čeka ponovni prolaz), a allowlista audit akcije `auth.admin_bulk_password_reset` je verzionisana na **v2**. Nema migracije | **zatvoreno** | kod + testovi + `389` | `bulk-password-reset.service` **16** (novi: preskok bez ijednog upisa + `invocationCallOrder` lock → re-read → upis), `bulk-password-reset.controller` **3**, `security` **14 suite / 112** (2 integracione preskočene), `audit-log|privacy|authentication` **89 suite / 598**; `nest build`/ESLint zeleni; route coverage **142/350** bez promjene baseline-a | || W2.51 | `BA-security-07` — bulk reset je bio **jedan poziv sa petljom u memoriji**: jedini trag o ishodu bili su HTTP brojači i `Logger.warn`, pa pad procesa, timeout proxyja ili izgubljen odgovor nisu ostavljali ni operation ID, ni podatak **koji** račun nije blokiran, ni retry (`PARTIAL` je bio terminalan). Nova migracija `20271202170000_w251_bulk_reset_manifest` (dvije aditivne tabele) je durable manifest koji se commit-uje **prije prvog bloka**: `BulkPasswordResetRun` + po jedan `BulkPasswordResetTarget` sa `subjectHash = sha256("bulk-reset:<runId>:<userId>")` (**per run**, pa isti račun u dvije operacije nije poveziv). Claim je uslovni `updateMany` (`RUNNING`, `attempts+1`, lease 2 min) — dva workera ne mogu uzeti isti target, mrtav worker ostavlja red koji se preuzima poslije lease-a. Pad bloka = `FAILED` + kod (`BLOCK_FAILED`) + backoff **15 s → 60 s → 5 min**; treći neuspjeh = `DEAD_LETTER` (`BLOCK_EXHAUSTED`); Redis akcelerator ima svoj brojač/flag (do 5) i nikad ne blokira run. `finalize` **izvodi** brojače iz target redova (nastavljen run daje iste brojeve), terminalni prelaz piše audit **jednom** (`dedupeKey = bulk-password-reset:<operationId>`), a `BulkPasswordResetResumeDispatcher` (60 s, `unref`, re-entrancy guard) nastavlja `RUNNING` runove starije od 30 s istim `processRun`. Operater čita `GET /security/bulk-password-reset` i `GET /security/bulk-password-reset/:operationId` (hash, status, `attempts`, kod greške — bez `userId`/adrese/poruke); neispravan id je `404 BULK_RESET_OPERATION_NOT_FOUND` bez DB poziva, a `POST` vraća i `operationId` | **zatvoreno** | kod + migracija + testovi + `390` | `bulk-password-reset.service` **19** (novi: manifest prije prvog bloka + per-run hash, `DEAD_LETTER` poslije tri neuspjeha uz jedan audit, restart-scenario → `COMPLETE` bez PII, `operation()` bez `userId`), `bulk-password-reset.controller` **7**, `bulk-password-reset.resume-dispatcher` **5**, `security` **15 suite / 124** (2 integracione preskočene); `nest build`/ESLint/`wiring:check` (99/637)/`db:migration-policy:check` (131) zeleni; route coverage **142/350** bez promjene baseline-a | || W2.52 | `BA-security-08` — prvi korak je bio **izmjeriti**, ne ponoviti audit: dužine su već bile ograničene (DTO je koristio zajedničke konstante audit modula), pa je taj dio nalaza bio zastario. Nedostajao je **ugovor**: `action` je bio obrazac (`^auth\.[A-Za-z0-9._-]+$`) i propuštao je `auth.not_a_real_action` kao legitiman filter, `userId` je bio „opaque id“ do 128 znakova (e-mail/session id u `entityId OR actorUserId`), nije bilo granice za zahtjev kao cjelinu, cursor nije bio potpisan ni vezan za filter — i odbijeni cursor je kroz rutu izlazio kao **`500`**, jer `AuditLogError` nije `HttpException` a controller ga nije mapirao. Sada `security-journal-query.ts` traži `action` iz **registrovanog kataloga** 18 `auth.*` akcija (`@IsIn` + `@MaxLength` = najduža registrovana), `userId` mora biti **cuid** (`@Matches(cuidParamPattern)`, isti ugovor kao W2.45), a `SecurityJournalQueryGuard` mjeri **cijeli URL** i odbija iznad budžeta koji je **zbir granica polja** (query 349, path+query 369) — prije `ValidationPipe`-a, poslije session/role guarda, sa `400 AUDIT_INVALID_QUERY`. Cursor je potpisan envelope v2 `{ v, id, f, s }` (`f = sha256(action\0userId)`, `s = HMAC-SHA256(secret, "v2|id|f")`, ključ je postojeći `private.auth.jwtSigningSecret` — bez novog secreta); verifikacija ide **prije** `repository.listAuthPage`, a bez ključa paginacija je `503 AUDIT_CURSOR_UNAVAILABLE` uz prvu stranicu koja i dalje radi. Controller mapira `AuditLogError`, pa je odbijeni cursor `400 AUDIT_INVALID_CURSOR`, a neočekivana greška se ne maskira. Nema migracije | **zatvoreno** | kod + testovi + `391` | `security-journal-cursor` **8**, `security-journal-query` **7**, `security-audit-log.controller` **24** (sa 16), `security|audit-log` **36 suite / 220** (4 integracione preskočene); `nest build`/ESLint/`wiring:check` (99/637) zeleni; route coverage **142/350** bez promjene baseline-a |
| W2.53 | `BA-security-09` — *(red u ovom ledgeru je izostao pri isporuci; upisan uz `W2.54` iz [392](../implementation/392-w253-critical-branch-evidence.md) i [09-security.md §22](audits/09-security.md))* audit je tvrdio da sedam najrizičnijih grana nema test i da su suiteovi compile-blocked; izmjereno: harness je već postojao (`run-isolated-integration.mjs` + CI `backend-integration` na Postgres/Redis), dvije grane su imale izvršeni dokaz (durable audit W2.24, registry recovery W2.22–23), a pet nije. Novi `security-rate-limits.integration.spec.ts` (**2**) i `step-up-marker-race.integration.spec.ts` (**5**), `bulk-password-reset.integration.spec.ts` proširen na **5** (TOCTOU pod `FOR UPDATE`, restart iz manifesta), `stepUpMarkerKey` eksportovan da suite koristi isti ključ | **zatvoreno** | kod + testovi + `392` | lokalno stvarni PostgreSQL (131 migracija) **7/7** real-DB slučajeva; marker suite **5/5** sa in-memory store-om (Redis grana CI-only); `security` **16 suite / 139 testa** |
| W2.54 | `BA-authorization-05` — `GET /auth/session` vraćao je `permissionKeys` kao union svih assignmenta i gubio OU/servis uz permisiju, pa je klijent mogao ponuditi instalacijsku akciju korisniku koji je ima samo u jednoj jedinici (backend odbija: `403`). Response sada nosi `grants` (permisija + `organizationalUnitId/Path` + `serviceId`) i `globalPermissionKeys`; globalni set se **ne računa novim pravilom** — za svaku kandidat-permisiju mapper pita `evaluateAuthorizationAccess` nad stvarnim kontekstom sa zahtjevom bez scopea, pa `scopeAgnosticPermissionKeys`, oba `else if` brancha i `isLocalOnly` uslov SuperAdmin bypassa ostaju samo u evaluatoru. `permissionKeys` zadržava značenje „drži negdje"; frontend dobija `hasGlobalPermission` (fail-closed bez fallbacka) i mijenja samo instalacijske površine (settings write, pet ops kartica, privacy, Teams, `audit.export`, config-version write/import), dok modulski pregledi i `reports.export` ostaju na unionu jer njihove rute primaju OU scope. Nema migracije, nema promjene guarda | **zatvoreno** | kod + testovi + `393` | `to-current-session-response.spec` **9**, `to-current-session-response.global-scope.contract.spec` **29**, `authorization|principal-context` **32 suite / 175 testa**, frontend **484 fajla / 1951 test**, `nest build`/ESLint/Prettier/`tsc -b` zeleni; `wiring:check` 99/637; route coverage **142/350** bez pomaka |
| W2.56 | `BA-authorization-07` — `reports` i `sla/compliance` montirali su **oba** guarda (`RoleGuard` + `OuAccessGuard`), pa je svaki request prolazio kroz `authorizeHttpExecution` dvaput, a SuperAdmin bypass audit (deduplikovan po requestu) zapisivao je samo prvu evaluaciju — request bi mogao biti odlučen jednom politikom, a auditiran drugom. Oba controllera sada montiraju **jedan** policy guard (`RoleGuard`), klasni `@RequireOrganizationalUnitScope` ostaje i `RoleGuard` ga čita sam; `OuAccessGuard` ostaje za 10 controllera gdje je jedini guard, a stackovanje dva policy guarda je zabranjeno i mašinski provjereno. Manifest regenerisan (`policyProof` bez `OuAccessGuard` na 21 ruti, 637 ruta nepromijenjeno). Nema migracije | **zatvoreno** | kod + testovi + `395` | `single-policy-guard` **5** (statičko pravilo nad svim controllerima + jedan potpun audit zapis), `authorization|reports|sla|audit-log|organizational-units|policy-packs` **167 suite / 896 testa**; build/lint zeleni; `wiring:check` 99/637; route coverage **142/350** bez pomaka |
| W2.55 | `BA-authorization-06` — dekoratori politike primali su `readonly string[]`, a evaluator je od tokena tražio samo „nije prazan", pa je typo (`ticket.reed`) zaključavao normalne korisnike dok je SuperAdmin prolazio kroz bypass — grešku je vidio samo onaj kome se nije mogla primijetiti. Sada `PermissionKey`/`AuthorizationRoleKey` tipovi u dekoratorima (`RequirePermissions`, `RequireAllPermissions`, `RequireRoles`, `AuditPermissions`), novi `authorization-key-catalog.ts` sa `assertKnown*` koji se zove **pri definiciji klase** (build sa typom se ne može podignuti) i evaluator odbija nepoznat token razlogom **`UNKNOWN_REQUIREMENT_TOKENS`** **prije** SuperAdmin grane; `evaluateResourcePolicy` dobija **`UNKNOWN_PERMISSION_KEY`** po istom pravilu, a `PermissionCatalogEntry.key` postaje `PermissionKey`. Nema migracije | **zatvoreno** | kod + testovi + `394` | `authorization-policy-token-contract` **12** (`@ts-expect-error` × 4 + module-load throw + deny za lokalnog SuperAdmina), `evaluate-authorization-access.fail-closed` **10**, `evaluate-resource-policy` **7**, `authorization` **29 suite / 180 testa**, ciljani moduli **130 suite / 779 testa**; `nest build`/ESLint zeleni; `wiring:check` 99/637; route coverage **142/350** bez pomaka |
Statusi: `_čeka_` · `u toku` · `zatvoreno` · `odgođeno (razlog)`. Redoslijed se ne mijenja bez zapisa ovdje.

## 13. Šablon izvještaja nakon svakog paketa

```
## <Paket> — <BA-nalaz> (<P>): <naslov>
Nalaz:      <šta je bilo pokvareno/nedokazano>
Promjena:   <kod; bez čega bi test pao>
Dokaz:      unit <n>, integration <n>, E2E <spec>, build/eslint/wiring/traceability <brojevi>
CI:         push <id> ✓, PR <id> ✓, E2E dispatch <id> ✓
Docs:       <audit §, paket NNN, registar, master plan, ovaj ledger>
Rizik:      <šta ostaje otvoreno i zašto>
Sljedeći paket: <ID> (BA-<nalaz>) — <razlog u jednom redu>
```
