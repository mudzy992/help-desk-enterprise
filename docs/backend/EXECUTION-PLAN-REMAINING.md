# Plan izvršenja preostalih valova (W1, W2, W3, W9, W8, W10, W11)

- **Ažurirano:** 2026-10-29
- **Izvor statusa:** [`backend-findings-plan.json`](backend-findings-plan.json) + `npm run audit:traceability` — 700 nalaza, **500 zatvoreno / 200 otvorena** (otvoreno: 49 P1 / 106 P2 / 45 P3).
- **Aktivni fokus:** Val 9 — W9.1–W9.18 prihvaćeni su po svojim paketnim gateovima; W9.19 (`BA-obs-05`, P2) je sljedeći i ne počinje prije završetka obavezne Faze 0. W9.13–W9.16 ostaju zatvoreni uz historijske CI/acceptance dokaze u paketima 508–511. W9.17 (`BA-obs-03`) i W9.18 (`BA-obs-04`) sada su prihvaćeni na osnovu speca 64: izolovani [run `52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167) **1/1** i širi [run `52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244) **21/21**; oba su imala uspješan E2E preflight i disposable-target attestation. Deploy-wait je u oba dispatcha bio `skipped`, pa se ne tvrdi da su testovi dokazano izvršeni na merge SHA-u; ne tvrdi se ni produkcijski deployment. Korisnik je izričito prihvatio oba nalaza. Detaljni closeouti i tehničke granice su u [paketima 508–513](implementation/508-w913-ba-health-13-minimal-worker-health.md), [509](implementation/509-w914-ba-health-14-probe-telemetry.md), [510](implementation/510-w915-ba-obs-01-bounded-support-bundle.md), [511](implementation/511-w916-ba-obs-02-bounded-support-bundle-admission.md), [512](implementation/512-w917-ba-obs-03-support-export-redaction.md) i [513](implementation/513-w918-ba-obs-04-support-bundle-step-up-approval.md).
- **Posljednji zatvoreni paket:** **W9.18 (`BA-obs-04`, P1)** — PR #256 je mergean kao `823a1fda2feac723de18b2237d47b846a0e7167a`; full push CI [`52267845816`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52267845816), attempt 3, prošao je; CI E2E **28/28**. Rezultati acceptance dispatcha nakon mergea: spec 64 **1/1** u `52277687167` i dodatni selektovani E2E **21/21** u `52278310244`. Deploy-wait je u oba acceptance dispatcha bio `skipped`, pa se ne tvrdi da su testovi izvršeni na merge SHA-u. Raniji run `52275783817` prekinut je zbog runner health-probe timeouta/watchdoga bez `results.json`; nije potvrđen funkcionalni testni kvar. Detalji: [paket 513](implementation/513-w918-ba-obs-04-support-bundle-step-up-approval.md).
- **Brzi linkovi:** [master plan](BACKEND-IMPLEMENTATION-MASTER-PLAN.md) · [zvanični izvještaj W9.13–W9.18](IZVJESTAJ-W9.13-W9.18.md) · [W9.0 paketni plan](implementation/495-w90-val9-execution-plan.md) · [W9.1 closeout](implementation/496-w91-ba-health-01-probe-cancellation.md) · [W9.2 closeout](implementation/497-w92-ba-health-02-cached-probe-single-flight.md) · [W9.3 closeout](implementation/498-w93-ba-health-03-future-heartbeat-rejection.md) · [W9.4 status/dokaz](implementation/499-w94-ba-health-04-configured-worker-staleness.md) · [W9.5 acceptance](implementation/500-w95-ba-health-05-setup-gate-exemption.md) · [W9.6 acceptance](implementation/501-w96-ba-health-06-schema-readiness.md) · [W9.7 historical snapshot](implementation/502-w97-ba-health-07-redis-capability-matrix.md) · [W9.8 closeout](implementation/503-w98-ba-health-08-api-lifecycle-readiness.md) · [W9.9 closeout](implementation/504-w99-ba-health-09-anonymous-health-ingress-budget.md) · [W9.10 closeout](implementation/505-w910-ba-health-10-controller-delivery-resource-leaks.md) · [W9.11 closeout](implementation/506-w911-ba-health-11-health-cache-control.md) · [W9.12 implementacija](implementation/507-w912-ba-health-12-monotonic-clock-cache-jitter.md) · [W9.13 status](implementation/508-w913-ba-health-13-minimal-worker-health.md) · [W9.14 closeout](implementation/509-w914-ba-health-14-probe-telemetry.md) · [W9.15 closeout](implementation/510-w915-ba-obs-01-bounded-support-bundle.md) · [W9.16 closeout](implementation/511-w916-ba-obs-02-bounded-support-bundle-admission.md) · [W9.17 status i lokalni dokaz](implementation/512-w917-ba-obs-03-support-export-redaction.md) · [W9.18 status i acceptance komanda](implementation/513-w918-ba-obs-04-support-bundle-step-up-approval.md) · [historijska arhiva i detaljni ledger](EXECUTION-PLAN-HISTORY.md).

**Princip:** ovaj dokument je živa koordinacijska mapa — redoslijed, preostali paketi, kapije, blokade i sljedeći korak. Završene trijaže i dugi paketni izvještaji su u povezanoj arhivi; kanonski detalji nalaza su u auditima i implementacijskim closeoutima. Pojedinačni paketi idu standardno **PR → zeleni CI → merge**; puni E2E radi se samo na kraju vala prema §10.

**Pravilo za pakete sa migracijom (od 2026-10-29):** grana se pripremi i pusha, pa se **korisnik pita** da uradi merge na `master` i primijeni migraciju; tek poslije toga post-merge run ima smisla, jer aplikacija odbija start bez `expectedSchemaMigration` (W3.85/W3.86 su pali tačno na tome: `/health` 503 jer backend nije podignut).<br>
**Status plana:** **aktivan ugovor** — ovo je redoslijed rada, ne želja. Mijenja se samo po §1.6.

## 1. Pravila kojih se striktno držim

1. **Jedan nalaz = jedan paket.** Kod + testovi + `audits/<modul>.md` + `BACKEND-FINDINGS-REGISTER.md` + `BACKEND-IMPLEMENTATION-MASTER-PLAN.md` + `backend-findings-plan.json` + implementacijski closeout + kratki handoff u §12 i detaljni historijski ledger u [EXECUTION-PLAN-HISTORY.md](EXECUTION-PLAN-HISTORY.md) — **u istom commitu**. Dokumentacija se nikad ne odvaja od koda.
2. **Nijedan paket ne počinje na nerazjašnjenom crvenom baseline-u.** Faza 0 (trijaža dnevnog full CI-ja) je kapija: klasa kvara (kod / okolina / stack) se dokumentuje prije prvog paketa.
3. **Redoslijed iz §3–§9 je obavezujući.** Unutar wave-a: prvo svi **P1**, pa **P2**, pa **P3**, redom kojim su navedeni.
4. **Izvještaj nakon paketa završava obavezno** linijom `Sljedeći paket: <ID> (BA-<nalaz>) — <razlog u jednom redu>`. Ako predlažem izmjenu reda, u istom izvještaju piše šta se mijenja i zašto, a plan se ažurira u sljedećem commitu.
5. **Standard dokaza:** (a) test koji pada prije i prolazi poslije; (b) za DB/Redis temu integration test ili dokumentovano zašto nije izvodljiv; (c) za korisniku vidljivo ponašanje E2E + `dispatch specs="<n>"`; (d) `nest build`, `eslint --max-warnings=0`, `wiring:check`, `audit:traceability` sa brojevima; (e) CI run ID-evi (push + PR, E2E kad je primjenjivo).
6. **Odstupanje** je dozvoljeno samo ako je obrazloženo zavisnošću ili novim dokazom, zabilježeno u detaljnom ledgeru [EXECUTION-PLAN-HISTORY.md](EXECUTION-PLAN-HISTORY.md) i u istom commitu kao paket. „Usput bih još ovo” nije odstupanje — to je novi nalaz i ide u registar.
7. **Nepromjenjive granice:** ne diram pre-existing eslint warninge u `problem-owner-eligibility.spec.ts` i `sla-scan-failure-quarantine.spec.ts`; ne diram flaky `admin-ops-i18n-coverage.spec.ts` / `break-glass-command.integration.spec.ts`; E2E/CAPTCHA problem rješavam na stacku (Admin → Sigurnost), ne izmjenom speca; telemetrija nikad ne nosi raw korisnički termin (samo hash/length).
8. **Migracije i owner odluke traže se prije početka paketa** koji ih traži (§11), ne usput.
9. **Wave je zatvoren** samo kad svi njegovi BA ID-evi imaju `zatvoreno` u generisanom planu **i** kad su acceptance gateovi iz §10 ispunjeni.
10. **Oznaka paketa = red izvršenja.** Ako nalaz uleti ranije od svog mjesta u §4, uzima **prvi slobodan broj**
    (kao `W2.17`–`W2.21` za auth klaster), a sve preostale oznake u tom valu se **preračunaju u istom commitu** —
    tabela staro→novo ide u §4.6. Time nikad ne postoje dvije oznake za isti broj niti rupa u nizu; istorija
    (spojeni closeouti, komentari u kodu) se **ne prepisuje**.

## 2. Faze

| Faza  | Šta                                                           | Zašto tu                                                                                                                                      |
| ----- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **0** | Trijaža dnevnog full CI-ja                                    | Nijedan dokaz novog paketa ne visi o nerazjašnjenom crvenom runu                                                                              |
| **1** | Val 1 — P1 slice: `xcut-08`, `xcut-18`, `xcut-20` (W1.5–W1.7) | Jedini P1 Vala 1 (destruktivni CLI) + dva jeftina security nalaza, nezavisni od svega                                                         |
| **2** | **Val 2** — 57 nalaza (W2.9–W2.65)                            | Substrat koji svi čitaju: OU/groups scope i sesija — i Val 8 (directory-sync, Teams, policy packs). Prvo ovdje = nema dvostrukog popravljanja |
| **3** | **Val 3** — 72 nalaza (W3.12–W3.94)                           | Integritet: change-log, config-versioning, privacy, SIEM, secreti. Naslanja se na Val 2, priprema Val 9/10                                    |
| **4** | Val 1 — ostatak: 14 nalaza (W1.8–W1.21)                       | Platformski dokazi (migration linter, readiness, Redis, metrike, CLI framework)                                                               |
| **5** | **Val 9** — 70 nalaza + planski paket `W9.0`                    | Provjera zdravlja, vidljivost sistema, operativno zdravlje i dokumentacija; ovdje se zatvaraju teme spremnosti/mjernih pokazatelja iz Vala 1 |
| **6** | **Val 8** — 148 nalaza + plan paket `W8.0`                    | Najveći val, ali **posljednji od domena**                                                                                                     |
| **7** | **Val 10** — CLI, data-repair, migration closure              | Koristi CLI framework iz Vala 1 i audit trag iz Vala 3                                                                                        |
| **8** | **Val 11** — regression, recovery drill, rescore, acceptance  | Završni gate                                                                                                                                  |

**Zašto Val 2 prije Vala 1:** Val 1 ima **1 P1** i on je izolovan (CLI), a 12 od 14 P2 su „dokaz/ugovor nedostaje” čiji kod živi u Val 9/10 — prvo njih znači raditi ih dvaput. Val 2 nosi **13 P1** u kodu koji svi ostali zovu.

**Zašto Val 9 prije Vala 8:** install acceptance (Val 8, `31 — install`) traži health/readiness dokaz, a Val 1 readiness/metrike nalazi se zatvaraju u Val 9 paketima.

### 2.1 Faza 0 — trenutna kapija

Faza 0 ostaje obavezna provjera prije svakog paketa: razriješiti relevantan crveni baseline i klasifikovati uzrok kao kod, okolina ili stack prije implementacije. Pojedinačne CI trijaže i logove čuvamo u [arhivi historije](EXECUTION-PLAN-HISTORY.md#2-historijske-faza-0-trijaže); starije zapise ne tretirati kao trenutni gate. Za W9.1, CI i stvarni PostgreSQL/Redis acceptance dokaz su u [paketu 496](implementation/496-w91-ba-health-01-probe-cancellation.md). W9.2 Faza 0 gate je ponovo provjeren prije koda; odluka i ograničenja starog crvenog runa su u [historiji §2.6](EXECUTION-PLAN-HISTORY.md#26-faza-0--baseline-prije-w92-nakon-w91), a zeleni CI closeout je u [paketu 497](implementation/497-w92-ba-health-02-cached-probe-single-flight.md). W9.15 Faza 0, lokalni gate i završni acceptance evidentirani su u [paketu 510](implementation/510-w915-ba-obs-01-bounded-support-bundle.md). Taj acceptance ne prenosi Fazu 0 na W9.16; Faza 0 je ponovljena i odluka je u [historiji §2.9](EXECUTION-PLAN-HISTORY.md#29-faza-0--baseline-prije-w916-ba-obs-02). W9.16 je zatvoren: PR #252 implementation acceptance i PR #253 repeat-safe spec fix su mergeani; post-merge deploy gate i spec 64 prošli su u master CI `51856096570`, a targeted dispatch `51857318940` dao je dodatni 1/1 dokaz. Faza 0 za W9.17 je ponovljena: jedan scheduled baseline integration pad ostao je neklasifikovan, a dva naredna disposable PostgreSQL + Redis runa prošla su; odluka i run ID-evi su u [historiji §2.10](EXECUTION-PLAN-HISTORY.md#210-faza-0--baseline-prije-w917-ba-obs-03) i [paketu 512](implementation/512-w917-ba-obs-03-support-export-redaction.md). Prije svakog narednog paketa ponoviti Fazu 0 prema pravilima iz §1.


## 3. Faza 1 — Val 1, P1 slice (3 paketa)

| Paket  | Nalaz        | Nalaz (naslov)                                                                                          |
| ------ | ------------ | ------------------------------------------------------------------------------------------------------- |
| `W1.5` | `BA-xcut-08` | Destruktivni/demo CLI ima write-by-default i hard-delete bez production target guarda, potvrde i audita |
| `W1.6` | `BA-xcut-18` | Request ID je neograničen untrusted input u logovima/envelopeu                                          |
| `W1.7` | `BA-xcut-20` | Nema centralnog structured log redaction i exception sanitizer ugovora                                  |

## 4. Faza 2 — Val 2 (57 paketa)

Klasteri su namjerni: nalazi u istom klasteru dijele kod i test harness, pa paket odmah plaća sljedećem.

### 4.1 P1 — scope enforcement: OU / users / groups (5)

| Paket   | Nalaz                        | Nalaz (naslov)                                                                       |
| ------- | ---------------------------- | ------------------------------------------------------------------------------------ |
| `W2.9`  | `BA-organizational-units-01` | OU control plane ignoriše actor OU/service scope i target hijerarhiju                |
| `W2.10` | `BA-users-01`                | ADMIN users control plane ignoriše OU/service scope                                  |
| `W2.11` | `BA-organizational-units-02` | Cross-instance stale `ouPath` cache privremeno zadržava pogrešan authorization scope |
| `W2.12` | `BA-groups-01`               | Group delete može tiho cascade obrisati/odvezati kritične cross-module resurse       |
| `W2.13` | `BA-groups-03`               | Fallback invariant dopušta nula ili više fallback grupa u istom OU-u                 |

### 4.2 P1 — sesija, MFA i privilegovani audit (6)

| Paket   | Nalaz                  | Nalaz (naslov)                                                                 |
| ------- | ---------------------- | ------------------------------------------------------------------------------ |
| `W2.14` | `BA-authentication-01` | Refresh oživljava session čiji registry red ne postoji                         |
| `W2.15` | `BA-authentication-02` | Opoziv sesije fail-open krši logout/password-reset garanciju tokom Redis kvara |
| `W2.16` | `BA-authentication-03` | MFA enrollment token i potvrda nisu atomski single-use                         |
| `W2.22` | `BA-users-03`          | Deactivate i identity transitioni ne opozivaju sesije/MFA lifecycle            |
| `W2.23` | `BA-security-02`       | Bulk reset ostavlja aktivne sesije nakon parcijalnog kvara                     |
| `W2.24` | `BA-security-03`       | Privilegovani auth audit je best-effort i može nestati                         |

**Ubačeno ranije (red izvršenja, §1.10):** auth klaster je izvršen prije svojih planiranih mjesta i pojeo oznake
`W2.17`–`W2.21`:

| Paket   | Nalaz                  | Status                           |
| ------- | ---------------------- | -------------------------------- |
| `W2.17` | `BA-authentication-04` | izvršeno (planirano `W2.48`)     |
| `W2.18` | `BA-authentication-05` | izvršeno (planirano `W2.49`)     |
| `W2.19` | `BA-authentication-06` | izvršeno (planirano `W2.50`)     |
| `W2.20` | `BA-authentication-07` | izvršeno (planirano `W2.51`)     |
| `W2.21` | `BA-authentication-08` | izvršeno (planirano `W2.63`, P3) |

Te planirane oznake su time oslobođene i preostali nalazi su preračunati u §4.6.

### 4.3 P1 — revokacija membershipa i atomičnost korisničkih operacija (2)

| Paket   | Nalaz          | Nalaz (naslov)                                                                  |
| ------- | -------------- | ------------------------------------------------------------------------------- |
| `W2.25` | `BA-groups-02` | Membership revoke kasni do 30 s za HTTP i do 5 min za WebSocket group room      |
| `W2.26` | `BA-users-02`  | Kreiranje usera/passworda/role nije atomsko i autorizacija role dolazi prekasno |

### 4.4 P2 (30)

| Klaster                                                                                                                                                                                                                                                                                                                                | Paketi i nalazi                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model dozvola (6)                                                                                                                                                                                                                                                                                                                      | `W2.27` `BA-authorization-03`, `W2.28` `BA-authorization-04`, `W2.29` `BA-rbac-01`, `W2.30` `BA-rbac-02`, `W2.31` `BA-rbac-03`, `W2.32` `BA-rbac-05`                                 |
| Organizacione jedinice (2)                                                                                                                                                                                                                                                                                                             | _izvršeno: `W2.36` (`BA-organizational-units-06`), `W2.37` (`-07`), `W2.58` `BA-organizational-units-04`, `W2.59` `-03`, `W2.60` `-05`, `W2.63` `-08`, `W2.64` `-09`_ — red zatvoren |
| Grupe (0)                                                                                                                                                                                                                                                                                                                              | _izvršeno: `W2.39`–`W2.43` (`BA-groups-04`–`08`)_                                                                                                                                    |
| Korisnici (0)                                                                                                                                                                                                                                                                                                                          | _izvršeno: `W2.44`–`W2.47` (`BA-users-06`–`09`)_                                                                                                                                     |
| Sigurnost (0)                                                                                                                                                                                                                                                                                                                          | _izvršeno: `W2.51`–`W2.53` (`BA-security-07`–`09`); red P2 zatvoren_                                                                                                                 |
| Autentikacija (4)                                                                                                                                                                                                                                                                                                                      | _izvršeno ranije kao `W2.17`–`W2.20` (`BA-authentication-04`–`07`)_                                                                                                                  |
| **Napomena (2026-11-28).** Oznake `W2.33`–`W2.35` iz reda „Organizacione jedinice" potrošene su na `BA-rbac-06`–`08` (planirano `W2.57`–`W2.59`), pa `BA-organizational-units-03`/`-04`/`-05` još nemaju svoju oznaku i uzimaju prve slobodne; `W2.36`/`W2.37` ostaju kako je planirano (`-06` izvršen kao `W2.36`, `-07` je `W2.37`). |

**Napomena (2026-12-01, uz `W2.58` — preraspodjela oznaka).** Red P3 je do sada ispisivao `W2.58` `BA-rbac-06`, `W2.59` `BA-rbac-07`, `W2.60` `BA-rbac-08` kao _buduće_ pakete, ali su ta tri nalaza isporučena još kao `W2.33`–`W2.35` ([367](implementation/367-w233-ba-rbac-06-distinct-affected-users.md), [368](implementation/368-w234-ba-rbac-07-dto-limits.md), [369](implementation/369-w235-ba-rbac-08-seeder-apply-consent.md)). Oznake `W2.58`–`W2.60` zato su dodijeljene trima **stvarno otvorenim P2** nalazima iz reda „Organizacione jedinice", po težini ispred P3 repa:

| Oznaka  | Nalaz                                                                        | Status                                                                                         |
| ------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `W2.58` | `BA-organizational-units-04` — DN case identitet nije enforcean u bazi       | izvršen ([399](implementation/399-w258-ba-organizational-units-04-dn-case-identity.md))        |
| `W2.59` | `BA-organizational-units-03` — stale-snapshot hierarchy rewrite              | izvršen ([401](implementation/401-w259-ba-organizational-units-03-hierarchy-serialization.md)) |
| `W2.60` | `BA-organizational-units-05` — principal invalidacija nakon mappinga/deletea | izvršen ([402](implementation/402-w260-ba-organizational-units-05-principal-invalidation.md))  |
| `W2.61` | `BA-groups-09` — lista/detail/`mine` bez paginacije i bez scope pushdowna    | izvršen ([403](implementation/403-w261-ba-groups-09-group-list-pagination.md))                 |
| `W2.62` | `BA-groups-10` — no-op PATCH i dalje piše                                    | izvršen ([404](implementation/404-w262-ba-groups-10-no-op-patch.md))                           |
| `W2.63` | `BA-organizational-units-08` — read/rewrite bez granica                      | izvršen ([405](implementation/405-w263-ba-organizational-units-08-operative-bounds.md))        |
| `W2.64` | `BA-organizational-units-09` — no-op PATCH piše                              | izvršen ([406](implementation/406-w264-ba-organizational-units-09-noop-patch.md))              |
| `W2.65` | `BA-security-10` — step-up bez abuse limita                                  | izvršen ([407](implementation/407-w265-ba-security-10-step-up-budget.md))                      |
| `W2.66` | `BA-security-11` — failure observability                                     | izvršen ([408](implementation/408-w266-ba-security-11-failure-observability.md))               |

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

_izvršeno: `W2.54`–`W2.57` (`BA-authorization-05`, `-06`, `-07`, `-08`)_ — `W2.58` `BA-organizational-units-04`, `W2.59` `BA-organizational-units-03`, `W2.60` `BA-organizational-units-05` (preuzeto iz reda P2, vidi napomenu uz `W2.58`), `W2.61` `BA-groups-09`, `W2.62` `BA-groups-10`, `W2.63` `BA-organizational-units-08`, `W2.64` `BA-organizational-units-09`, `W2.65` `BA-security-10`, `W2.66` `BA-security-11`

_`BA-authentication-08` je izvršen ranije kao `W2.21`; njegova planirana oznaka (`W2.63`) je time oslobođena. Nakon `W2.47` (2026-12-07) cijeli niz je pomjeren za jedno: `W2.54`–`W2.66`._

### 4.6 Preračunavanje oznaka (staro → novo)

Zapis uz §1.10: auth klaster (`BA-authentication-04`–`08`) izvršen je kao `W2.17`–`W2.21`, pa su njegove
planirane oznake (`W2.48`–`W2.51`, `W2.63`) oslobođene. Preostali **P1 i P2** nalazi pomjereni su za pet mjesta
(`W2.17`–`W2.47` → `W2.22`–`W2.52`), a **P3** za jedno (`W2.52`–`W2.62` → `W2.53`–`W2.63`), jer se pomak
zatvorio na oslobođenim oznakama. `W2.64`/`W2.65` ostaju iste. Poslije `W2.47` (2026-12-07) red „Sigurnost" počinje od `W2.48`, pa
cijeli Val 2 ima tačno 57 paketa (`W2.9`–`W2.66`), bez rupe i bez dvostruke oznake.

**Dopuna (2026-12-01).** `W2.38` nije otišao na `BA-groups-04` nego na hardening uz `W2.37c`, pa je red „Grupe" pomjeren za jedno: `BA-groups-04` = **`W2.39`**, `-05`–`08` = `W2.40`–`W2.43`. Broj paketa se ne mijenja.

| Staro            | Nalaz                                                                                                                                                                            | Novo                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `W2.17`          | `BA-users-03`                                                                                                                                                                    | **`W2.22`**                                                                         |
| `W2.18`          | `BA-security-02`                                                                                                                                                                 | **`W2.23`**                                                                         |
| `W2.19`          | `BA-security-03`                                                                                                                                                                 | **`W2.24`**                                                                         |
| `W2.20`          | `BA-groups-02`                                                                                                                                                                   | **`W2.25`**                                                                         |
| `W2.21`          | `BA-users-02`                                                                                                                                                                    | **`W2.26`**                                                                         |
| `W2.22`–`W2.47`  | `BA-authorization-03`–`04`, `BA-rbac-01`–`03`/`05`, `BA-organizational-units-03`–`07`, `BA-groups-04`–`08`, `BA-users-06`–`09`, `BA-security-04`–`09` (26 nalaza, redom iz §4.4) | **`W2.27`–`W2.52`** (+5)                                                            |
| `W2.48`–`W2.51`  | `BA-authentication-04`–`07`                                                                                                                                                      | _izvršeno kao `W2.17`–`W2.20`_                                                      |
| `W2.52`–`W2.62`  | `BA-authorization-05`–`08`, `BA-rbac-06`–`08`, `BA-groups-09`–`10`, `BA-organizational-units-08`–`09` (11 nalaza, redom iz §4.5)                                                 | **`W2.53`–`W2.63`** (+1 na pomak, jer je `W2.48`–`W2.52` već popunjeno P2 nalazima) |
| `W2.63`          | `BA-authentication-08`                                                                                                                                                           | _izvršeno kao `W2.21`_                                                              |
| `W2.64`, `W2.65` | `BA-security-10`, `BA-security-11`                                                                                                                                               | nepromijenjeno                                                                      |

## 5. Faza 3 — Val 3 (72 paketa)

### 5.1 P1 — privatnost (4)

| Paket   | Nalaz           | Nalaz (naslov)                                                                                                                            |
| ------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `W3.12` | `BA-privacy-01` | Legal hold write koristi `privacy.view` — izvršen ([409](implementation/409-w312-ba-privacy-01-legal-hold-manage.md))                     |
| `W3.13` | `BA-privacy-02` | Anonimizacija je trajno parcijalna pri mid-flight kvaru — izvršen ([410](implementation/410-w313-ba-privacy-02-erasure-step-manifest.md)) |
| `W3.14` | `BA-privacy-03` | Retention Redis lock može isteći i obrisati tuđi lease — izvršen ([411](implementation/411-w314-ba-privacy-03-retention-lease.md))        |
| `W3.15` | `BA-privacy-04` | Audit redaction nije atomska niti chain-safe — izvršen ([412](implementation/412-w315-ba-privacy-04-audit-redaction-epoch.md))            |

### 5.2 P1 — change-log integritet (5)

| Paket   | Nalaz        | Nalaz (naslov)                                                                                                                                                                   |
| ------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `W3.16` | `BA-clog-05` | Transaction atomarnost nije dio API ugovora; mutation i log mogu commitati odvojeno — izvršen ([413](implementation/413-w316-ba-clog-05-change-log-transaction.md))              |
| `W3.17` | `BA-clog-01` | Missing path se predstavlja kao null; add/remove null promjene potpuno nestaju — izvršen ([414](implementation/414-w317-ba-clog-01-missing-null-op-model.md))                    |
| `W3.18` | `BA-clog-02` | Prazni objekti/nizovi nemaju path; create/delete/replace može imati netačan ili prazan diff — izvršen ([415](implementation/415-w318-ba-clog-02-empty-containers.md))            |
| `W3.19` | `BA-clog-03` | Recorder ne provodi reason/action/entity/resource invariants i dopušta međusobno kontradiktoran red — izvršen ([416](implementation/416-w319-ba-clog-03-recorder-invariants.md)) |
| `W3.20` | `BA-clog-04` | Nema centralne redakcije/allowliste; before/after/changes mogu trajno duplicirati secret/PII — izvršen ([417](implementation/417-w320-ba-clog-04-central-redaction.md))          |

### 5.3 P1 — SIEM webhook (3)

| Paket   | Nalaz                          | Nalaz (naslov)                                                                                                                                         |
| ------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `W3.21` | `BA-security-audit-webhook-03` | Proizvoljan HTTP(S) cilj omogućava SSRF i plaintext izvoz — izvršen ([418](implementation/418-w321-ba-security-audit-webhook-03-egress-policy.md))     |
| `W3.22` | `BA-security-audit-webhook-01` | 24h failure nepovratno odbacuje sigurnosni backlog — izvršen ([419](implementation/419-w322-ba-security-audit-webhook-01-quarantine-replay.md))        |
| `W3.23` | `BA-security-audit-webhook-02` | Aktivacija preskače događaje nastale prije prvog ticka — izvršen ([420](implementation/420-w323-ba-security-audit-webhook-02-activation-watermark.md)) |

### 5.4 P1 — postavke i secreti (3) — _prvi paket traži odobrenje migracije_

| Paket   | Nalaz            | Nalaz (naslov)                                                                                                                                                                          |
| ------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `W3.24` | `BA-settings-01` | Secret vrijednosti se čuvaju kao plaintext JSON bez envelope encryptiona — izvršen ([421](implementation/421-w324-ba-settings-01-secret-envelope-encryption.md))                        |
| `W3.25` | `BA-settings-02` | Security konfiguracija i realtime događaj nisu cluster-atomic niti distribuirano invalidirani — izvršen ([422](implementation/422-w325-ba-settings-02-cluster-atomic-configuration.md)) |
| `W3.26` | `BA-settings-03` | Concurrent dependency write skew može commitovati nevažeće globalno stanje — izvršen ([423](implementation/423-w326-ba-settings-03-serialized-configuration-writes.md))                 |

### 5.5 P1 — config-versioning: lock, apply, scope (5) — _traži odobrenje migracije_

| Paket   | Nalaz                                     | Nalaz (naslov)                                                                                                                                                                                                                                                                                                                                                  |
| ------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `W3.27` | `BA-config-versioning-04`                 | Paralelna aktivacija nema lock/CAS ni DB invariant jednog ACTIVE reda — izvršen ([424](implementation/424-w327-ba-config-versioning-04-single-active-activation.md))                                                                                                                                                                                            |
| `W3.28` | `BA-config-versioning-05`                 | Apply/rollback je nedokumentovan replace/upsert/skip hibrid i ACTIVE nije dokaz parityja — izvršen ([425](implementation/425-w328-ba-config-versioning-05-per-domain-apply-parity.md))                                                                                                                                                                          |
| `W3.29` | `BA-config-versioning-06`                 | Konfigurisani scopes ne ograničavaju collect/apply; sve domene se i dalje primjenjuju — izvršen ([426](implementation/426-w329-ba-config-versioning-06-scope-gated-collect-apply.md))                                                                                                                                                                           |
| `W3.30` | `BA-config-versioning-03`                 | Isključena validacija označava DRAFT validnim i dopušta neprovjeren destructive apply — izvršen ([427](implementation/427-w330-ba-config-versioning-03-validation-always-gates-activation.md))                                                                                                                                                                  |
| `W3.31` | `BA-config-versioning-07`                 | Export sa settings.write može iznijeti privatne/environment-bound vrijednosti bez step-upa — izvršen ([428](implementation/428-w331-ba-config-versioning-07-export-requires-identity-proof.md))                                                                                                                                                                 |
| `W3.32` | `BA-config-versioning-08` + `-09` + `-10` | `nextVersionNumber` read-max race, status bez CAS-a i rollback red van transakcije — isti mehanizam (odluka izvan transakcije), pa izvršeni zajedno; `-08`/`-09`/`-10` su time povučeni naprijed iz P2 serije (W3.60–W3.62) — izvršen ([429](implementation/429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md))                     |
| `W3.33` | `BA-config-versioning-11`                 | Catalog/forms/templates tiho preskaču missing red, a parity to ne vidi (applied vs live) — povučen naprijed iz P2 serije (W3.63) — izvršen ([430](implementation/430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md))                                                                                                                         |
| `W3.64` | `BA-config-versioning-12`                 | Shadow ne zapisuje SHADOW status, actor, rezultat ni acceptance threshold — povučen naprijed iz P2 serije — izvršen ([431](implementation/431-w364-ba-config-versioning-12-shadow-evidence.md))                                                                                                                                                                 |
| `W3.65` | `BA-config-versioning-13`                 | Unsigned potvrđuje isti operator; nema key ID/rotation/source allowlist/anti-replay — povučen naprijed iz P2 serije — izvršen ([432](implementation/432-w365-ba-config-versioning-13-package-identity.md))                                                                                                                                                      |
| `W3.66` | `BA-config-versioning-14`                 | Parser nema granularne nested count/depth/size budžete — budžeti po polju (`schema`, `weeklyHours`, `settings`) uz globalne granice iz `W3.65` — izvršen ([433](implementation/433-w366-ba-config-versioning-14-package-field-budgets.md))                                                                                                                      |
| `W3.67` | `BA-config-versioning-15`                 | List/get/diff nepaginirani, snimak bez size/hash/corruption budžeta — stranica sa cursorom, SHA-256 otisak uz snimak, budžeti za veličinu i diff, backfill CLI — izvršen ([434](implementation/434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md))                                                                                          |
| `W3.68` | `BA-config-versioning-16`                 | Snimak/replike/`importMeta` bez retention matrice — kategorija `configContent` (default 0, minimum 365, dry-run), redakcija uz preračunat otisak, `409 CONFIG_SNAPSHOT_REDACTED` na svakoj odluci, autor-anonimizacija, migracija `20271220100000_w368_config_retention` — izvršen ([435](implementation/435-w368-ba-config-versioning-16-retention-matrix.md)) |

### 5.5a Numeracija paketa — pravilo i preslikavanje

Petlja je nekoliko puta **povukla P2 nalaze naprijed**, pa su brojevi iz tabele 5.6 zauzeti prije nego što su njihovi paketi došli na red. Prvo je `W3.32`/`W3.33` otišlo config-versioning nalazima `-08`/`-09`/`-10` i `-11`, a zatim su izvršeni `W3.64`–`W3.69` (config-versioning `-12`…`-17`). Time je **cijeli blok `W3.32`–`W3.41`** iz 5.6, rezervisan za `BA-clog-06`…`-15`, postao nevažeći.

**Pravilo (od `W3.70`):** broj se dodjeljuje **pri izvršavanju**, iz prvog slobodnog broja serije, i to po redu izvršavanja. Rezervacije iz 5.6/5.7 koje tim brojevima smetaju se **pomjeraju naprijed**, a ne prepisuju preko izvršenih paketa. Pomjeranje je besplatno jer rezervisani brojevi nisu nigdje linkovani — jedina referenca je ovaj dokument.

| broj            | izvršeno / rezervisano                                                                                                                                                                         | stari red (više ne važi)                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `W3.32`         | `BA-config-versioning-08` + `-09` + `-10` ([429](implementation/429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md))                                                | `BA-clog-06`                                                |
| `W3.33`         | `BA-config-versioning-11` ([430](implementation/430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md))                                                                         | `BA-clog-07`                                                |
| `W3.64`–`W3.69` | `BA-config-versioning-12`…`-17` ([431](implementation/431-w364-ba-config-versioning-12-shadow-evidence.md)–[436](implementation/436-w369-ba-config-versioning-17-post-commit-invalidation.md)) | `BA-config-versioning-12`…`-17` (isti nalazi, bez kolizije) |
| `W3.70`         | `BA-clog-06` ([437](implementation/437-w370-ba-clog-06-json-pointer-paths.md))                                                                                                                 | `W3.32`                                                     |
| `W3.71`         | `BA-clog-07` ([439](implementation/439-w371-ba-clog-07-array-semantics.md))                                                                                                                    | `W3.33`                                                     |
| `W3.72`         | `BA-clog-08` ([440](implementation/440-w372-ba-clog-08-append-only-chain.md))                                                                                                                  | `W3.34`                                                     |
| `W3.73`         | `BA-clog-09` ([441](implementation/441-w373-ba-clog-09-actor-snapshot.md))                                                                                                                     | `W3.35`                                                     |
| `W3.74`         | `BA-clog-10` ([442](implementation/442-w374-ba-clog-10-bounded-history-reads.md))                                                                                                              | `W3.36`                                                     |
| `W3.75`         | `BA-clog-11` ([443](implementation/443-w375-ba-clog-11-versioned-diff-parser.md))                                                                                                              | `W3.37`                                                     |
| `W3.76`         | `BA-clog-12` ([444](implementation/444-w376-ba-clog-12-change-log-retention.md))                                                                                                               | `W3.38`                                                     |
| `W3.77`         | `BA-clog-13` ([445](implementation/445-w377-ba-clog-13-compact-change-log-diff.md))                                                                                                            | `W3.39`                                                     |
| `W3.78`         | `BA-clog-14` ([446](implementation/446-w378-ba-clog-14-change-log-correlation.md))                                                                                                             | `W3.40`                                                     |
| `W3.79`         | `BA-clog-15` ([447](implementation/447-w379-ba-clog-15-mutation-coverage.md))                                                                                                                  | `W3.41`                                                     |
| `W3.80`–`W3.84` | ~~`W3.80` `BA-clog-16`~~ (izvršeno, [466](implementation/466-w380-ba-clog-16-change-log-diff-budget.md)); ~~`W3.81` `BA-clog-17`~~ (izvršeno, [467](implementation/467-w381-ba-clog-17-canonical-json-order.md)); ~~`W3.82` `BA-clog-18`~~ (izvršeno, [468](implementation/468-w382-ba-clog-18-actor-kinds.md)); ~~`W3.83` `BA-clog-19`~~ (izvršeno, [469](implementation/469-w383-ba-clog-19-read-order-tie-break.md)); `BA-clog-20`                                                                                                                                                                             | `W3.70`–`W3.74`                                             |
| `W3.85`–`W3.93` | `BA-security-audit-webhook-10/11`, `BA-privacy-12/13`, `BA-settings-10/11`, `BA-config-versioning-18/19/20`                                                                                    | `W3.75`–`W3.83`                                             |

Sljedeći put kad plan i stvarnost se razminu, vrijedi isto: uzmi prvi slobodan broj, upiši preslikavanje ovdje i pomjeri rezervacije.

### 5.6 P2 (38)

| Klaster                | Paketi i nalazi                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| change-log (10)        | ~~`W3.70` `BA-clog-06`~~ (izvršeno u `W3.70`, [437](implementation/437-w370-ba-clog-06-json-pointer-paths.md)), ~~`W3.71` `BA-clog-07`~~ (izvršeno u `W3.71`, [439](implementation/439-w371-ba-clog-07-array-semantics.md)), ~~`W3.72` `BA-clog-08`~~ (izvršeno u `W3.72`, [440](implementation/440-w372-ba-clog-08-append-only-chain.md)), ~~`W3.73` `BA-clog-09`~~ (izvršeno u `W3.73`, [441](implementation/441-w373-ba-clog-09-actor-snapshot.md)), ~~`W3.74` `BA-clog-10`~~ (izvršeno u `W3.74`, [442](implementation/442-w374-ba-clog-10-bounded-history-reads.md)), ~~`W3.75` `BA-clog-11`~~ (izvršeno u `W3.75`, [443](implementation/443-w375-ba-clog-11-versioned-diff-parser.md)), ~~`W3.76` `BA-clog-12`~~ (izvršeno u `W3.76`, [444](implementation/444-w376-ba-clog-12-change-log-retention.md)), ~~`W3.77` `BA-clog-13`~~ (izvršeno u `W3.77`, [445](implementation/445-w377-ba-clog-13-compact-change-log-diff.md)), ~~`W3.78` `BA-clog-14`~~ (izvršeno u `W3.78`, [446](implementation/446-w378-ba-clog-14-change-log-correlation.md)), ~~`W3.79` `BA-clog-15`~~ (izvršeno u `W3.79`, [447](implementation/447-w379-ba-clog-15-mutation-coverage.md)) |
| SIEM webhook (6)       | ~~`W3.42` `BA-security-audit-webhook-04`~~ (izvršeno u `W3.42`, [448](implementation/448-w342-ba-security-audit-webhook-04-commit-safe-settle.md)), ~~`W3.43` `BA-security-audit-webhook-05`~~ (izvršeno u `W3.43`, [449](implementation/449-w343-ba-security-audit-webhook-05-state-lease.md)), ~~`W3.44` `BA-security-audit-webhook-06`~~ (izvršeno u `W3.44`, [450](implementation/450-w344-ba-security-audit-webhook-06-visible-tick-failures.md)), ~~`W3.45` `BA-security-audit-webhook-07`~~ (izvršeno u `W3.45`, [451](implementation/451-w345-ba-security-audit-webhook-07-key-entropy-rotation.md)), ~~`W3.46` `BA-security-audit-webhook-08`~~ (izvršeno u `W3.46`, [452](implementation/452-w346-ba-security-audit-webhook-08-payload-budget-redaction.md)), ~~`W3.47` `BA-security-audit-webhook-09`~~ (izvršeno u `W3.47`, [453](implementation/453-w347-ba-security-audit-webhook-09-exchange-matrix.md))                                                                                                                                                                                                                                                |
| privacy (7)            | ~~`W3.48` `BA-privacy-05`~~ (izvršeno u `W3.48`, [454](implementation/454-w348-ba-privacy-05-deletion-manifest.md)), ~~`W3.49` `BA-privacy-06`~~ (izvršeno u `W3.49`, [455](implementation/455-w349-ba-privacy-06-export-download-delivery.md)), ~~`W3.50` `BA-privacy-07`~~ (izvršeno u `W3.50`, [456](implementation/456-w350-ba-privacy-07-federated-mfa-fallback.md)), ~~`W3.51` `BA-privacy-08`~~ (izvršeno u `W3.51`, [457](implementation/457-w351-ba-privacy-08-export-budget.md)), ~~`W3.52` `BA-privacy-09`~~ (izvršeno u `W3.52`, [458](implementation/458-w352-ba-privacy-09-request-outbox.md)), ~~`W3.53` `BA-privacy-10`~~ (izvršeno u `W3.53`, [459](implementation/459-w353-ba-privacy-10-erasure-ledger-chain.md)), ~~`W3.54` `BA-privacy-11`~~ (izvršeno u `W3.54`, [460](implementation/460-w354-ba-privacy-11-listing-pagination.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| settings (5)           | ~~`W3.55` `BA-settings-04`~~ (izvršeno u `W3.55`, [461](implementation/461-w355-ba-settings-04-install-owned-write-policy.md)), ~~`W3.56` `BA-settings-06`~~ (izvršeno u `W3.56`, [462](implementation/462-w356-ba-settings-06-redaction-sentinel.md)), ~~`W3.57` `BA-settings-07`~~ (izvršeno u `W3.57`, [463](implementation/463-w357-ba-settings-07-settings-request-correlation.md)), ~~`W3.58` `BA-settings-08`~~ (izvršeno u `W3.58`, [464](implementation/464-w358-ba-settings-08-dependent-reset-history.md)), ~~`W3.59` `BA-settings-09`~~ (izvršeno u `W3.59`, [465](implementation/465-w359-ba-settings-09-settings-revision-etag-preview-token.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| config-versioning (10) | ~~`W3.60` `BA-config-versioning-08`, `W3.61` `BA-config-versioning-09`, `W3.62` `BA-config-versioning-10`~~ (izvršeno u `W3.32`), ~~`W3.63` `BA-config-versioning-11`~~ (izvršeno u `W3.33`), ~~`W3.64` `BA-config-versioning-12`~~ (izvršeno u `W3.64`), ~~`W3.65` `BA-config-versioning-13`~~ (izvršeno u `W3.65`), ~~`W3.66` `BA-config-versioning-14`~~ (izvršeno u `W3.66`), ~~`W3.67` `BA-config-versioning-15`~~ (izvršeno u `W3.67`), ~~`W3.68` `BA-config-versioning-16`~~ (izvršeno u `W3.68`), ~~`W3.69` `BA-config-versioning-17`~~ (izvršeno u `W3.69`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### 5.7 P3 (15)

~~`W3.80` `BA-clog-16`~~ (izvršeno u `W3.80`, [466](implementation/466-w380-ba-clog-16-change-log-diff-budget.md)), ~~`W3.81` `BA-clog-17`~~ (izvršeno u `W3.81`, [467](implementation/467-w381-ba-clog-17-canonical-json-order.md)), ~~`W3.82` `BA-clog-18`~~ (izvršeno u `W3.82`, [468](implementation/468-w382-ba-clog-18-actor-kinds.md)), ~~`W3.83` `BA-clog-19`~~ (izvršeno u `W3.83`, [469](implementation/469-w383-ba-clog-19-read-order-tie-break.md)), ~~`W3.84` `BA-clog-20`~~ (izvršeno u `W3.84`, [470](implementation/470-w384-ba-clog-20-change-log-test-matrix.md)), ~~`W3.85` `BA-security-audit-webhook-10`~~ (izvršeno u `W3.85`, [471](implementation/471-w385-ba-security-audit-webhook-10-reconciliation.md)), ~~`W3.86` `BA-security-audit-webhook-11`~~ (izvršeno u `W3.86`, [472](implementation/472-w386-ba-security-audit-webhook-11-bigint-counters.md)), ~~`W3.87` `BA-privacy-12`~~ (izvršeno u `W3.87`, [473](implementation/473-w387-ba-privacy-12-processing-record-evidence.md)), ~~`W3.88` `BA-privacy-13`~~ (izvršeno u `W3.88`, [474](implementation/474-w388-ba-privacy-13-notice-cache-validator.md)), ~~`W3.89` `BA-settings-10`~~ (izvršeno u `W3.89`, [475](implementation/475-w389-ba-settings-10-central-value-budget.md)), ~~`W3.90` `BA-settings-11`~~ (izvršeno u `W3.90`, [476](implementation/476-w390-ba-settings-11-propagation-policy.md)), ~~`W3.91` `BA-config-versioning-18`~~ (izvršeno u `W3.91`, [477](implementation/477-w391-ba-config-versioning-18-stratified-shadow-sample.md)), ~~`W3.92` `BA-config-versioning-19`~~ (izvršeno u `W3.92`, [478](implementation/478-w392-ba-config-versioning-19-audit-for-creates-reads-and-refusals.md)), ~~`W3.93` `BA-config-versioning-20`~~ (izvršeno u `W3.93`, [479](implementation/479-w393-ba-config-versioning-20-test-matrix.md)), ~~`W3.94` `BA-settings-12`~~ (izvršeno u `W3.94`, [480](implementation/480-w394-ba-settings-12-snapshot-secret-read.md))

## 6. Faza 4 — Val 1, ostatak (14 paketa)

| Paket   | Nalaz        | Nalaz (naslov)                                                                                  |
| ------- | ------------ | ----------------------------------------------------------------------------------------------- |
| `W1.8`  | `BA-xcut-13` | Migracije nemaju expand/backfill/contract linter i destruction approval manifest                |
| `W1.9`  | `BA-xcut-14` | Budući migration timestampi do 2027-10 ruše pouzdanu chronology disciplinu                      |
| `W1.10` | `BA-xcut-12` | Readiness ne dokazuje schema kompatibilnost, write capability ni queue flow                     |
| `W1.11` | `BA-xcut-15` | Redis reconnect/offline queue/circuit-breaker i namespace contract nisu potpuni                 |
| `W1.12` | `BA-xcut-16` | Admin realtime je process-local i gubi cross-replica događaje                                   |
| `W1.13` | `BA-xcut-11` | DB timeout/instrumentation ne pokriva kompletno lock/transaction/dedicated-client ponašanje     |
| `W1.14` | `BA-xcut-19` | Globalni guard/filter/interceptor wiring zavisi od feature modula bez centralnog manifest testa |
| `W1.15` | `BA-xcut-21` | Metric cardinality i distributed trace propagation nisu dokazani                                |
| `W1.16` | `BA-xcut-22` | Nema globalnog/distribuiranog inbound rate limit ugovora                                        |
| `W1.17` | `BA-xcut-25` | CLI-ji nemaju zajednički target fingerprint/operator audit/transaction safety framework         |
| `W1.18` | `BA-xcut-26` | Raw body se kopira za svaki JSON request umjesto samo potpisanih webhook ruta                   |
| `W1.19` | `BA-xcut-27` | Shutdown hooks se uključuju dvaput u API bootstrapu                                             |
| `W1.20` | `BA-xcut-28` | Recent request log je samo process-local volatilni buffer                                       |
| `W1.21` | `BA-xcut-32` | Seed koristi zaseban client mimo common pool/metrics/startup konfiguracije                      |

**W1.9 post-review korekcija (2026-12-19):** nezavisna reprodukcija je pokazala da nova migracija s prefiksom „danas” može sortirati prije zamrznutog maksimuma, a prazni/nedostajući `order.json` prolazi kao valjan. Korekcija u [482 §8](implementation/482-w19-ba-xcut-14-migration-timeline.md) sada dopušta timestamp od baseline snapshot dana do danas (ne traži da nova migracija nadmaši već primijenjeni 2028 historijski prefiks), a odbija ranije datume, nepotpun release-order manifest i neiskorištene baseline waiver-e. Lokalni dokaz: `migration-timestamps.test.mjs` 14/14; chronology gate 155 migracija, 106 historijskih budućih prefiksa, 4 prihvaćena historijska defekta, 0 novih budućih; bez DB migracije. Post-review PR/CI/redeploy još nisu evidentirani.

**W1.16 aktivan paket (2026-12-15):** implementacija i lokalni Redis/ACL dokaz su gotovi, bez DB migracije. PR [#211](https://github.com/mudzy992/help-desk-enterprise/pull/211) na head `df3236a` ima zeleni CI run [`49537721179`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537721179): backend build/full Jest, PostgreSQL + Redis integration, frontend, container/supply-chain, Docs guard, mapped E2E critical flows i `CI gate` su prošli. Browser check [`152522231065`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537721179/job/152522231065) potvrđuje **2 passed / 0 failed / 0 flaky / 0 skipped**; selector testovi su **22/22**, a cijeli diff bira `specs=47`, `fallback=false`. Perf smoke [`49537720943`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537720943) je zelen: **12/12 k6 pragova passed**, `service_catalog_contract_failures=0`, nema tagovanih neočekivanih HTTP/network/catalog failurea; query-budget avg **2.683** preko **50.952** application requests naspram kapije **3.24**, p95/max **8/60**. Historijski Perf run [`49531504184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504184) pao je na `http_req_failed`, dvije catalog contract failures i avg **4.974 / 5.717**; API-log nije prikazao non-2xx, a artifact/job log vraća `EOF`, zato root cause starog pada nije pouzdano utvrđen. Novi Perf run dodaje status/error-code i catalog-field dijagnostiku i ostavlja Redis limiter uključenim uz CI-only cap **100.000/IP/60 s** (210 VU-ova dijele loopback IP); cap uklanja zajednički IP limit kao testni confound, ali nije dokaz da je limiter uzrok prethodnog pada. Trenutni Perf acceptance prolazi; PR #211 merged je na [`953b219`](https://github.com/mudzy992/help-desk-enterprise/commit/953b2191fe1c49b01de06dbbfc204e83dc220e23), a nezavisni post-review je dokumentovan u [489 §5](implementation/489-w116-ba-xcut-22-global-http-rate-limit.md) i PR #223. Detalji su u [489](implementation/489-w116-ba-xcut-22-global-http-rate-limit.md).

**W1.17 post-review closeout:** PR [#212](https://github.com/mudzy992/help-desk-enterprise/pull/212) merged at [`1ceace3`](https://github.com/mudzy992/help-desk-enterprise/commit/1ceace36689b834158024a29ec55a7c1f8ab1aaf). Original disposable PostgreSQL + Redis proof is run `49791397290`; subsequent mapped critical-flow E2E passed in `49803689771` after positive attestation. Independent review is in [490 §5](implementation/490-w117-ba-xcut-25-cli-safety-framework.md); no production DB operation was performed.

**W1.18 `BA-xcut-26` closeout:** PR [#224](https://github.com/mudzy992/help-desk-enterprise/pull/224) merged at [`1e04c21`](https://github.com/mudzy992/help-desk-enterprise/commit/1e04c219939cd10bd75f2703ef6823ffb590df86). Selective raw JSON capture keeps the 512 KiB body cap and urlencoded support; local targeted bootstrap/Teams suites passed 27/27. PR E2E run `50662904640` failed, but its logs/artifacts returned EOF; post-merge master CI [`50665155325`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50665155325) passed E2E **28/28** and the CI gate. The initial failure was not reproduced; its root cause remains unknown. No DB migration or production DB operation.

**W1.19 `BA-xcut-27` je zatvoren:** faza 0 je prošla na CI runu `50667105546` (backend, PostgreSQL + Redis, frontend, container/supply-chain, Docs guard, E2E 28/28, CI gate zeleni). Regression test je prvo pao sa dva hook poziva, a nakon uklanjanja duplikata prolazi 1/1; PR #226 je spojen na `master` (`9c06ac4`). PR CI `50675155796`, perf smoke/k6 `50675155832` i post-merge CI `50677594584` su prošli; E2E `specs=47`, `fallback=false`, post-merge 2/2. Detalji su u [492](implementation/492-w119-ba-xcut-27-single-shutdown-hook.md). Nema deploymenta ni produkcijske DB operacije.

Ako se u Fazi 5 pokaže da je nalaz nerazdvojiv od Val 9 koda (npr. readiness iz `39 — health`), zatvara se **u tom paketu**, a ovdje se upisuje „zatvoreno W9.x” — plan to dozvoljava (precedent: `BA-docs-01` zatvoren W2.7, a broji se u Val 9).

## 7. Faza 5 — Val 9 (71 nalaz ukupno; W9.0 plan paket prvi)

`W9.0` je **planski paket Vala 9** (vlasnik, tačan spisak BA ID-jeva, zavisnosti od Valova 1/2/3 i dokaz za svaki nalaz), definisan u [`495-w90-val9-execution-plan.md`](implementation/495-w90-val9-execution-plan.md). Plan je dokumentacijski dovršen. Val 9 obuhvata 71 nalaz; nakon zatvaranja W9.13–W9.18 ima 19 zatvorenih i 52 otvorena. W9.1–W9.18 su prihvaćeni po paketnim gateovima. Za W9.17 (`BA-obs-03`) i W9.18 (`BA-obs-04`) korisnik je prihvatio spec-64 rezultate: `52277687167` 1/1 i `52278310244` 21/21; preflight i attestation disposable targeta prošli su. Deploy-wait je u oba dispatcha bio `skipped`, pa se ne tvrdi izvršenje na merge SHA-u. [Službeni rasponski izvještaj](IZVJESTAJ-W9.13-W9.18.md) i tehnički closeouti [508–513](implementation/508-w913-ba-health-13-minimal-worker-health.md) sadrže detalje. Sljedeći je W9.19 (`BA-obs-05`, P2); obavezna Faza 0 prije implementacije još nije provedena. Testovi ne predstavljaju produkcijski deployment.

### Matrica realizacije Vala 9

Svaki red predstavlja zaseban paket. Naziv nalaza vodi do izvornog audita; kriterij prihvatanja navodi ciljanu provjeru, a potpuni dokaz nalazi se u [planu W9.0](implementation/495-w90-val9-execution-plan.md). Po završetku paketa dokaznu ćeliju dopuniti vezom na implementacijski zapis, CI ID/pokretanje i rezultat; paket se ne označava zatvorenim bez tog traga. Redoslijed paketa je obavezan. `BA-docs-01` je ranije zatvoren u W2.7 i zato nema novi paket W9.

| Paket | Nalaz | Prioritet i opis iz audita | Dokaz prihvatanja |
|---|---|---|---|
| `W9.1` | `BA-health-01` (P1) | [`withTimeout` ne otkazuje DB/Redis operaciju; javna periodična provjera može gomilati zaglavljene operacije](audits/39-health.md) | Test s bazom podataka i Redisom potvrđuje otkazivanje po isteku roka; ponovljene provjere ne gomilaju klijente ni naredbe; integracija obuhvata prekid rada i oporavak. |
| `W9.2` | `BA-health-02` (P2) | [CachedProbe pokreće novu operaciju nakon TTL-a iako prethodna provjera još čeka](audits/39-health.md) | [Zatvoreno — paket 497](implementation/497-w92-ba-health-02-cached-probe-single-flight.md): lokalni spec **16/16**; PR CI [run `51087093920`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087093920) prošao, uključujući PostgreSQL + Redis integraciju i E2E critical flows. |
| `W9.3` | `BA-health-03` (P2) | [Vremenska oznaka signala radnika iz budućnosti svodi se na starost nula i može prikriti neaktivan proces](audits/39-health.md) | W9.3 kod je mergean u PR #235 kao `693e6dac`; cadence-derived formula refactor uključen je u PR #236 i mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`; PR CI `51188133934`, Perf `51188133890` i post-merge CI `51280585865` prošli su. Red/green, 5.000 ms inkluzivna granica i `+1 ms` rejection su pokriveni; detalji u [paketu 498](implementation/498-w93-ba-health-03-future-heartbeat-rejection.md). Nema potvrde produkcijskog deploymenta. |
| `W9.4` | `BA-health-04` (P2) | [Krajnja tačka/CLI radnika koristi fiksnih 120 s i može odstupati od konfigurisanog praga signala rada](audits/39-health.md) | Zatvoreno — [paket 499](implementation/499-w94-ba-health-04-configured-worker-staleness.md). PR #236 CI `51188133934` i Perf `51188133890` zeleni; backend, PG/Redis, frontend, container/supply-chain, Docs, E2E critical flows **28/28**, CI gate i CI/production-image Node engine assertions passed. `BA-health-04` je zatvoreno (W9.4); nema DB migracije. PR #236 je mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`; post-merge CI `51280585865` je prošao, deployment nije potvrđen. |
| `W9.5` | `BA-health-05` (P2) | [`/health/worker` nije izuzeta od početnog podešavanja i tokom prekida baze ne daje nezavisan signal radnika](audits/39-health.md) | Zatvoreno: lokalni HTTP/startup test pokriva tri health rute kroz `APP_GUARD` u incomplete-setup i DB-outage stanjima (6 suiteova / 34 testa; AppModule startup/wiring 1 suite / 2 testa). PR #237 CI `51292156480` i Perf `51292156535` prošli su; PR merged kao `0a4ecff63c7945f50092c79856e60a3a9056df81`. Post-merge CI `51297702772` prošao je deploy wait i mapirani E2E critical flows. Detalji i granice: [500 — W9.5](implementation/500-w95-ba-health-05-setup-gate-exemption.md). |
| `W9.6` | `BA-health-06` (P2) | [`SELECT 1` pri provjeri spremnosti ne potvrđuje kompatibilnost sheme/migracija ni potrebne aplikacijske upite](audits/39-health.md) | **Zatvoreno — [paket 501](implementation/501-w96-ba-health-06-schema-readiness.md).** Real PostgreSQL migration/schema i `AppSetting` write/read/rollback integration prošli su u PR CI `51322884835` (attempt 2); PR #239 je mergean kao `f60b7bfc3f81c248ed3a182553cd1c0180504b1a`. Status u paketu 501 je pre-merge historijski snapshot. |
| `W9.7` | `BA-health-07` (P2) | [Redis `PING` ne potvrđuje upis, TTL, pub/sub ni mogućnosti BullMQ-a koje aplikacija zahtijeva](audits/39-health.md) | Zatvoreno: real-Redis 7.4.2 matrica prošla je 4/4; PR CI [`51358424394`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51358424394), PG+Redis job `158693766131`, E2E `158693764261`, CI gate `158701801829` i Perf `51358424613` su prošli. PR #240 je mergean kao `b283a1b9962ec4dae32a2c133253f747ec9685dc`; post-merge CI `51367328023` je zelen. Detalji u [ledgeru](EXECUTION-PLAN-HISTORY.md) i historijskom pre-merge snapshotu [502](implementation/502-w97-ba-health-07-redis-capability-matrix.md). |
| `W9.8` | `BA-health-08` (P2) | [Nedostaje stanje dovršenog pokretanja i pražnjenja za sigurno postepeno puštanje nove verzije](audits/39-health.md) | Zatvoreno: API `starting`/`draining` odmah vraća 503 bez dependency probe worka (`not_checked`); `ready` zadržava postojeću semantiku; SIGINT/SIGTERM drain prethodi Nest teardownu, liveness ostaje 200. Fokusirani HTTP/lifecycle **40/40**, wiring **14/14**, build, full ESLint, traceability/Docs i wiring **99/642** prošli su lokalno. PR #241 je mergean kao `163a31fe5c106a237e14084260b3434d8284f3e4`; PR CI `51392950078` i Perf `51392950022` zeleni su na head SHA-u `1606b6e44e5c08aa3322118bff46857220b6b91b`. Post-merge CI `51401285263` imao je E2E/CI-gate failure u attemptu 1 zbog nedostupne target attestation prije specova; isti merge SHA prošao je E2E (**27 passed, 0 failed/skipped, 1 flaky recovered on retry**) i CI gate u attemptu 2. Post-merge PostgreSQL + Redis job je `skipped` po push-event pravilu; PR integration job je passed. Nema potvrđenog produkcijskog deploymenta. Detalji: [paket 503](implementation/503-w98-ba-health-08-api-lifecycle-readiness.md). |
| `W9.9` | `BA-health-09` (P2) | [Anonimnim rutama zdravlja nedostaje rubna zaštita, ograničenje učestalosti i čvrst budžet HTTP resursa](audits/39-health.md) | **Zatvoreno.** PR #242 head `6c1bce2abf6b0fd5170baecd3a2db93eaf91c763` prošao je CI `51460517619` uključujući PG+Redis job `159040720843`, Perf/k6 `51460517504`, merge commit `fbd767a1c612e2fd010fc31ff2e262f87420710d` i post-merge CI `51467132871`. Detalji i granice su u [paketu 504](implementation/504-w99-ba-health-09-anonymous-health-ingress-budget.md). |
| `W9.10` | `BA-health-10` (P2) | [Nema integracijskih dokaza za kontroler, isporuku, otkazivanje ni curenje resursa](audits/39-health.md) | **Zatvoreno.** PR #243 mergean kao `d4cb91099aaef81dc10a86e164db0a3d533923c9`; PR CI `51576490038` attempt 2 (PG+Redis job `159425776402`, 165/165), Perf `51576490077`, post-merge push CI `51584474038` i targeted E2E dispatch `51587163744` prošli su. Prvi timing assertion failure i fix/retry su u [paketu 505](implementation/505-w910-ba-health-10-controller-delivery-resource-leaks.md). |
| `W9.11` | `BA-health-11` (P3) | [Odgovori provjere zdravlja ne postavljaju izričito `Cache-Control: no-store`](audits/39-health.md) | **Zatvoreno.** PR #244 final-head CI `51611145868` (PG+Redis job `159523807235`, E2E 28/28, CI gate), Perf `51611145856` i merge `211e35ab8d6c7fed04fba974a81b6dfb17accef4` prošli su; post-merge CI `51616171618` prošao je E2E 28/28 i CI gate. Detalji: [paket 506](implementation/506-w911-ba-health-11-health-cache-control.md). |
| `W9.12` | `BA-health-12` (P3) | [CachedProbe koristi zidni sat; vraćanje sata unazad može produžiti predmemoriju, a replikama nedostaje vremenski pomak](audits/39-health.md) | **Zatvoreno.** `health-probes.spec.ts` rollback/jitter **22/22**; health modul **63 passed / 18 lokalno skipped**; PR #245 CI `51621368357` (PG+Redis `159558079198`, E2E 28/28, gate `159576817864`), Perf `51621368289`, merge `c5d8cf293954bba9e30a9b759dc62f6302d87431` i post-merge CI `51627174804` (E2E 28/28, gate `159587314493`) prošli su. Post-merge PG+Redis `159577438034` skipped po push-scopeu; PR integration job je acceptance dokaz. Detalji: [paket 507](implementation/507-w912-ba-health-12-monotonic-clock-cache-jitter.md). Korisnik je potvrdio uspješan W9.12 produkcijski redeploy; post-merge E2E provjerava ciljni SHA i čeka podudaranje. To ne potvrđuje kasnije master izmjene. |
| `W9.13` | `BA-health-13` (P3) | [Javna ruta radnika otkriva tačnu starost signala i ne razlikuje kvar Redisa od nedostajućeg signala](audits/39-health.md) | **Zatvoreno.** `/health/worker` ne izlaže age/timestamp/raw error; Redis outage ima zasebnu zatvorenu kategoriju. PR #246 final-head CI `51671214836` (PG+Redis job `159724060353`, E2E `159727764102`, gate `159736400312`), Perf `51671214736`, merge `db927a02f846dc0e3ac77355269f437a62aae815` i post-merge master CI `51675120748` (E2E `159740999038`, gate `159746066944`) prošli su. Post-merge PG+Redis skipped je po push-scopeu; nema deployment tvrdnje. Detalji: [paket 508](implementation/508-w913-ba-health-13-minimal-worker-health.md). |
| `W9.14` | `BA-health-14` (P3) | [Nedostaju mjerne oznake i lokalni zapisi o kategoriji greške, trajanju, predmemoriji i otkazivanju provjere](audits/39-health.md) | **Zatvoreno — [paket 509](implementation/509-w914-ba-health-14-probe-telemetry.md).** Red/green telemetry regression **1/1**; svih **1.389** Jest putanja izvršeno jednom kroz 16 serijskih shardova (**1.225 suiteova / 8.009 passed; 164 suitea / 569 skipped** lokalno). Final-head PR #248 CI `51764679396` prošao je s realnim PostgreSQL + Redis jobom `160027851414`, E2E critical flows `160030320118` i CI gate `160038382807`; Perf/k6 `51764679406` prošao je; merge commit `084d1065910cb876f129eaf246886b160120c145`; post-merge CI `51768141535`, E2E `160041892882` i CI gate `160046834836` prošli su. Post-merge PG+Redis `160038997124` skipped je po push-scopeu; PR integration job je acceptance dokaz. Lokalni build/lint, wiring/cardinality/traceability/docs checks su zeleni. Nema potvrđenog produkcijskog deploymenta. |
| `W9.15` | `BA-obs-01` (P1) | [Globalni skup konfiguracije, audita i zapisa učitava se, serijalizuje i komprimuje u ZIP u memoriji API procesa](audits/40-observability.md) | **Zatvoreno — [paket 510](implementation/510-w915-ba-obs-01-bounded-support-bundle.md).** Final-head CI, real PostgreSQL + Redis acceptance, Perf i post-merge master CI su prošli; post-merge integration je skipped po push-scopeu, a PR integration job je acceptance dokaz. Zatvara se samo `BA-obs-01`; Na W9.15 checkpointu su `BA-obs-02`–`BA-obs-18` i audit 40 §18 ostali otvoreni; W9.16–W9.18 su kasnije zatvoreni odvojenim paketima. |
| `W9.16` | `BA-obs-02` (P1) | [Nema ograničenja istovremenosti, učestalosti, veličine ni trajanja; paralelni izvozi mogu iscrpiti memoriju, CPU i petlju događaja](audits/40-observability.md) | **Zatvoreno — [paket 511](implementation/511-w916-ba-obs-02-bounded-support-bundle-admission.md).** PR #252 CI `51838667157` (real PostgreSQL + Redis) i Perf `51838667151` passed; merge `269451dc077c23d0feb6b4d9d213ebfa93859d45`. PR #253 izolovao je E2E aktera; CI `51852778339`, Perf `51852778369` i spec-64 dispatch `51852792460` prošli su; merge `9b8552ff512c374ec0aacca86e90dc4d7f90327a`. Post-merge deploy-gated master CI `51856096570` potvrdio je ciljnu verziju i spec 64 **1/1**; targeted dispatch `51857318940` dodatno je prošao **1/1**. Admission limiti nisu mijenjani. |
| `W9.17` | `BA-obs-03` (P1) | [Nedavna evidencija i metapodaci audita izvoze se bez centralne redakcije ličnih i povjerljivih podataka](audits/40-observability.md) | **Zatvoreno — [paket 512](implementation/512-w917-ba-obs-03-support-export-redaction.md).** PR #255 merged; izolovani spec 64 prošao je **1/1** u [runu `52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167). U [runu `52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244) spec 64 je uključen u selektovani skup od **21 passed / 0 failed / 0 flaky / 0 skipped**. E2E preflight i disposable-target attestation prošli su. Deploy-wait je u oba dispatcha bio `skipped`, pa se ne tvrdi izvršenje na merge SHA-u. Korisnik je izričito prihvatio nalaz na osnovu ovih rezultata. |
| `W9.18` | `BA-obs-04` (P1) | [Podrazumijevano uključen globalni izvoz osjetljivih podataka nema ponovnu provjeru identiteta, razlog, odobrenje, opseg ni vremensko ograničenje](audits/40-observability.md) | **Zatvoreno — [paket 513](implementation/513-w918-ba-obs-04-support-bundle-step-up-approval.md).** PR [#256](https://github.com/mudzy992/help-desk-enterprise/pull/256) merged kao `823a1fda2feac723de18b2237d47b846a0e7167a`. Kodni CI [`52246538168`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538168) i Perf [`52246538167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538167) prošli su; full push CI [`52267845816`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52267845816), attempt 3, prošao je uz E2E **28/28**. Spec-64 dispatch `52277687167` prošao je 1/1, a selektovani E2E dispatch `52278310244` prošao je 21/21; preflight i disposable-target attestation su prošli. Deploy-wait u oba dispatcha bio je `skipped`, pa se ne tvrdi izvršenje na merge SHA-u. Korisnik je prihvatio nalaz. Prethodni run `52275783817` bio je runner health-probe/watchdog prekid, ne potvrđen testni defekt. |
| `W9.19` | `BA-obs-05` (P2) | [Snimku konfiguracije nedostaje posebna lista dozvoljenih polja i pravilo za tajne; uključuje preširok poslovni sadržaj](audits/40-observability.md) | Prije implementacije završiti Fazu 0: pregledati i evidentirati aktuelni CI/PR/master baseline, klasifikovati svaki crveni nalaz (kod/okolina/stack) i zaustaviti se ako ostane nerazjašnjen. Zatim testovima dokazati eksplicitnu dozvoljenu listu i invariant isključenja tajni/poslovnih podataka. E2E selektor mora preskočiti install-wizard specove; bazu ne resetovati. Faza 0 je još pending; W9.19 nije započet. |
| `W9.20` | `BA-obs-06` (P2) | [Izvoz obuhvata cijeli lanac audita bez ograničenja opsega/datuma/zapisa/veličine i sažetka integriteta](audits/40-observability.md) | Ograničenja i sažetak integriteta izvoza audita provjeravaju se nad stvarnim zapisima, filtrima datuma/opsega i graničnim limitima. |
| `W9.21` | `BA-obs-07` (P2) | [Audit izvoza nastaje tek nakon generisanja; ne bilježe se neuspjeli/prekinuti pokušaji ni preuzimanje](audits/40-observability.md) | Testovi trajnog životnog ciklusa audita obuhvataju uspješne, neuspješne, prekinute i preuzete izvoze. |
| `W9.22` | `BA-obs-08` (P2) | [GET/prefetch može pokrenuti skupu export operaciju ili CSRF-like side effect](audits/40-observability.md) | W9.18 je uklonio legacy `GET /support-bundle`; potvrditi da GET/list/prefetch ne pokreću request, approval ni export, da mutacije ostaju eksplicitni POST i da CSRF/origin granica ima E2E dokaz. Finding ostaje otvoren do zasebnog acceptancea. |
| `W9.23` | `BA-obs-09` (P2) | [Zadržavanje i period nedavnih zapisa nemaju maksimum; zadržavanje audita nije povezano, a zahtjeva se primjenjuje kasno](audits/40-observability.md) | Granični testovi maksimalnog zadržavanja i nedavnog vremenskog prozora te efektivne politike zadržavanja u bazi i zahtjevima. |
| `W9.24` | `BA-obs-10` (P2) | [Čitanje konfiguracije ne koristi atomarni snimak jedne revizije](audits/40-observability.md) | Test s dvije PostgreSQL veze potvrđuje da izvoz čita jednu dosljednu reviziju konfiguracije tokom istovremenog upisa. |
| `W9.25` | `BA-obs-11` (P2) | [ZIP-u nedostaju sažetak/potpis/šifriranje/manifest veličina po dijelu te upravljani istek i opoziv](audits/40-observability.md) | Ugovorni test artefakta provjerava veličinu, sažetak, potpis, šifriranje i upravljani istek/opoziv za svaki dio; uključuje negativne testove izmjene. |
| `W9.26` | `BA-obs-12` (P2) | [Mjerenja petlje događaja i WebSocket-a su samo najbolji pokušaj kroz zapise, a ne pouzdan tipiziran ugovor mjernih pokazatelja](audits/40-observability.md) | Testovi prikupljanja tipiziranih mjernih pokazatelja petlje događaja i WebSocket-a provjeravaju stabilne oznake, odsustvo zamjene zapisima i ograničen broj serija. |
| `W9.27` | `BA-obs-13` (P2) | [Nije dokazano da je nadzor petlje događaja aktivan u radniku; WebSocket izvještavač se trajno gasi nakon kašnjenja](audits/40-observability.md) | Integracijski test radnika potvrđuje aktivaciju nadzora i oporavak WebSocket izvještavača nakon zastoja petlje događaja. |
| `W9.28` | `BA-obs-14` (P2) | [Nema integracijskih testova servisa/kontrolera, opterećenja/istovremenosti, redakcije ni greške izvoza](audits/40-observability.md) | Matrica testova servisa, kontrolera, opterećenja, istovremenosti, redakcije i neuspjelog izvoza; svi blokirani skupovi moraju se moći prevesti i proći. |
| `W9.29` | `BA-obs-15` (P3) | [Nedavnom zapisu nedostaje ograničenje veličine/dubine poruke, a zadržavanje međuspremnika nije garantovano po danima](audits/40-observability.md) | Testovi odbijanja prevelikih i predubokih poruka te determinističkog trajanja i zadržavanja međuspremnika. |
| `W9.30` | `BA-obs-16` (P3) | [Povratni pozivi izvještavača ne izoluju greške zapisivača, a vrijednosti opcija nisu provjerene](audits/40-observability.md) | Matrica zapisivača koji izaziva grešku i neispravnih opcija potvrđuje izolaciju povratnih poziva i strogu provjeru vrijednosti. |
| `W9.31` | `BA-obs-17` (P3) | [Broj WebSocket klijenata je lokalan za instancu i dostupan samo za otklanjanje grešaka; nema ukupnog broja klastera ni stanja nedostupnosti](audits/40-observability.md) | Integracija dvije WebSocket instance razlikuje lokalni broj od ukupnog broja u klasteru i nedostupnog stanja; provjerava semantiku i brojčanu raznovrsnost oznaka. |
| `W9.32` | `BA-obs-18` (P3) | [Jedan od pet skupova testova blokiran je pri prevođenju zbog generisanih Prisma/autorizacijskih tipova](audits/40-observability.md) | Izgradnja bez mreže s generisanim Prisma klijentom te prevođenje i uspješno izvršavanje svih ranije blokiranih skupova observability testova. |
| `W9.33` | `BA-ops-01` (P1) | [Vremenska ograničenja periodičnih provjera ne otkazuju rad baze/Redisa/BullMQ-a i mogu gomilati zaglavljene operacije](audits/41-ops-health.md) | Test otkazivanja vremenskog ograničenja sa stvarnim PostgreSQL-om, Redisom i BullMQ-om potvrđuje da nema zaglavljenih operacija i da je oporavak ograničen. |
| `W9.34` | `BA-ops-02` (P1) | [Obavijest se preuzima prije slanja; pad nakon preuzimanja može trajno izgubiti početno upozorenje](audits/41-ops-health.md) | Test pada procesa nakon preuzimanja zadatka i ponovnog pokretanja potvrđuje da se početno upozorenje ponavlja i isporučuje, bez tihog gubitka. |
| `W9.35` | `BA-ops-03` (P1) | [Uspjeh jednog kanala zatvara događaj, pa neuspjeli kanal e-pošte/Teams-a nema vlastiti ponovni pokušaj](audits/41-ops-health.md) | Integracija stanja i ponovnih pokušaja po kanalu potvrđuje da uspjeh jednog kanala ne zatvara drugi kanal koji nije uspio. |
| `W9.36` | `BA-ops-04` (P1) | [Upit primalaca tiho ograničava listu na prvih 50 i izostavlja ostale ovlaštene primaoce](audits/41-ops-health.md) | Integracijski test s više od 50 primalaca potvrđuje potpunu, ograničenu isporuku i izričito izvještavanje o pokrivenosti. |
| `W9.37` | `BA-ops-05` (P1) | [Životni ciklus i deduplikacija rezervnih upozorenja postoje samo u memoriji te se gube/udvostručuju nakon ponovnog pokretanja ili na replikama](audits/41-ops-health.md) | Test ponovnog pokretanja i dvije instance potvrđuje trajnu i jedinstvenu deduplikaciju te životni ciklus rezervnog upozorenja. |
| `W9.38` | `BA-ops-06` (P1) | [Izlazni URL za Teams/nadzor nema dozvoljenu listu domena/IP adresa; postoji SSRF rizik za operativne podatke i zahtjeve](audits/41-ops-health.md) | Testni skup za SSRF obuhvata dozvoljene DNS/IP adrese, privatne i rezervisane raspone, preusmjeravanja i DNS ponovno vezivanje; zabranjeni izlazni pozivi ostaju blokirani. |
| `W9.39` | `BA-ops-07` (P1) | [Utišavanje/osnovno stanje DLQ-a mijenja Redis prije audita; greška audita ostavlja globalnu izmjenu neevidentiranom](audits/41-ops-health.md) | Ubrizgavanje greške audita potvrđuje da se izmjena utišavanja/DLQ odbije ili vrati unazad prije promjene u Redisu. |
| `W9.40` | `BA-ops-08` (P2) | [Utišavanje postoji samo u Redisu i može nestati ili biti zanemareno tokom prekida, vraćanja ili pražnjenja](audits/41-ops-health.md) | Testovi trajnog utišavanja tokom prekida Redisa, pražnjenja/vraćanja i rada više izvršilaca. |
| `W9.41` | `BA-ops-09` (P2) | [Dodatna e-pošta i Teams isporuke nemaju trajan dnevnik po primaocu i kanalu](audits/41-ops-health.md) | Trajni dnevnik po primaocu i kanalu, zakup obrade/ponovni pokušaj i integracija djelimične isporuke s PostgreSQL-om. |
| `W9.42` | `BA-ops-10` (P2) | [Prvo nenulto osnovno stanje DLQ-a prihvata se bez upozorenja; ručno postavljeno stanje koristi vremenski neusklađen snimak](audits/41-ops-health.md) | Testovi prvog nenultog početnog stanja DLQ-a i zastarjelog/neusklađenog snimka potvrđuju da se upozorenje ne potiskuje. |
| `W9.43` | `BA-ops-11` (P2) | [Skup HTTP/WS mjernih podataka trajno se odbacuje pri grešci Redisa; djelimične greške toka se ne provjeravaju](audits/41-ops-health.md) | Ubrizgavanje greške Redisa i djelimičnog skupa potvrđuje da se mjerni podaci zadrže ili se gubitak/umanjena funkcionalnost izričito zabilježi, a ne prešuti. |
| `W9.44` | `BA-ops-12` (P2) | [Obrada Redis keyPrefix-a za SCAN/MGET WebSocket signala rada nije dosljedna i može dati lažno nepoznato stanje](audits/41-ops-health.md) | Test prostora ključeva s prefiksom u stvarnom Redisu za SCAN/MGET WebSocket signala rada, uz izolovano čišćenje. |
| `W9.45` | `BA-ops-13` (P2) | [Greška SCAN-a tretira se kao pronađen signal rada, pa se prekid mjerenja može prikazati kao nula](audits/41-ops-health.md) | Ubrizgana greška Redis SCAN-a daje nepoznato/umanjeno stanje, nikada lažno nulu ili ispravno stanje. |
| `W9.46` | `BA-ops-14` (P2) | [Ručni spisak redova i djelimični kvar provjera ne prikazuju potpunu očekivanu i opaženu pokrivenost](audits/41-ops-health.md) | Matrica djelimičnih provjera potvrđuje očekivanu i opaženu pokrivenost redova te prikazane nedostatke. |
| `W9.47` | `BA-ops-15` (P2) | [OpsAlert-u nedostaju enum/ograničenja i pravila veličine sheme detalja; stanje, Redis i isporuka nisu atomarni](audits/41-ops-health.md) | Testovi ograničenja/sheme baze i istovremenih prelaza stanja za enum, veličinu/shema JSON-a i atomarno stanje upozorenja/isporuke (uz prethodno odobrenje migracije ako je potrebno). |
| `W9.48` | `BA-ops-16` (P2) | [Nepoznati signal često postaje neaktivan bez posebnog upozorenja o degradaciji prikupljača](audits/41-ops-health.md) | Ugovor nepoznatog signala emituje upozorenje o degradaciji prikupljača; oporavak ga uklanja tek nakon provjere podataka. |
| `W9.49` | `BA-ops-17` (P2) | [Kontrolna ploča prikazuje sirovi `lastError`/detalje poštanskog sandučića korisnicima sa dozvolom pregleda](audits/41-ops-health.md) | Testovi kontrolne ploče prema dozvolama potvrđuju da se sirovi detalji `lastError`/poštanskog sandučića nikad ne serijalizuju. |
| `W9.50` | `BA-ops-18` (P2) | [Čišćenje historije je najbolji pokušaj, bez audita i kontrolne tačke pravnog zadržavanja/izvoza](audits/41-ops-health.md) | Testovi greške brisanja/zadržavanja, audita i pravne zabrane brisanja/izvoznog kontrolnog zapisa; odluka vlasnika o roku zadržavanja mora prethoditi implementaciji. |
| `W9.51` | `BA-ops-19` (P2) | [Sedam od 12 skupova blokirano je pri prevođenju; nedostaju dokazi pada, prebacivanja, više replika i vježbe prekida rada](audits/41-ops-health.md) | Prevesti svih 12 skupova i izvršiti matricu pada, prelaska na rezervni sistem, više replika i prekida rada nad privremenim PostgreSQL/Redis/BullMQ okruženjem. |
| `W9.52` | `BA-ops-20` (P3) | [Petlja događaja koristi prosjek umjesto p95/maksimuma i ne broji prekinute HTTP odgovore](audits/41-ops-health.md) | Jedinični testovi i prikupljanje mjernih pokazatelja potvrđuju p95/maksimum i semantiku prekinutih HTTP odgovora, uz ograničen broj oznaka. |
| `W9.53` | `BA-ops-21` (P3) | [Radnja potvrde koristi dozvolu pregleda umjesto posebne izričite dozvole](audits/41-ops-health.md) | Testovi manifesta dozvola i čuvara razlikuju mogućnost potvrde upozorenja od pregleda; E2E za vidljivu akciju. |
| `W9.54` | `BA-ops-22` (P3) | [Postavke upozorenja čitaju se bez granice atomske revizije; nevažeće vrijednosti tiho prelaze na podrazumijevane](audits/41-ops-health.md) | Integracija postavki vezanih za reviziju i granični testovi neispravnih vrijednosti; bez tihog vraćanja na podrazumijevano. |
| `W9.55` | `BA-ops-23` (P3) | [Dodatni primaoci nemaju provjeru domene/vlasništva ni pokazatelj skraćivanja/pokrivenosti](audits/41-ops-health.md) | Ugovorni testovi vlasništva/domene primaoca i pokazatelja skraćivanja/pokrivenosti, uključujući odbijanje neovlaštenog primaoca. |
| `W9.56` | `BA-ops-24` (P3) | [`sendTest` izaziva vanjski efekat prije audita i nema idempotency ključ iz zahtjeva](audits/41-ops-health.md) | Testovi greške audita i idempotentnog slanja potvrđuju da audit prethodi vanjskom slanju; lažni transport potvrđuje da nema dvostrukog sporednog efekta. |
| `W9.57` | `BA-docs-02` (P1) | [Manifest nema jedinstveno ograničenje/shema; duplirani slug može spojiti javne metapodatke s ograničenim sadržajem](audits/42-docs.md) | Testovi jedinstvenosti i sheme manifesta potvrđuju da duplirani slug ne može spojiti javne metapodatke s ograničenim sadržajem. |
| `W9.58` | `BA-docs-03` (P2) | [Provjera manifesta pri radu validira samo niz `pages`, ne oblik/ulogu/dio/slug/datoteku](audits/42-docs.md) | Negativna matrica provjere manifesta u izvršavanju za uloge, dio, slug, putanju datoteke i potpunu shemu stranice. |
| `W9.59` | `BA-docs-04` (P2) | [Nedostajuće BS/EN datoteke tiho se preskaču, pa se djelimična kopija označi kao učitana](audits/42-docs.md) | Nedostajuća BS/EN datoteka artefakta obara učitavanje u cjelini; pokretanje i stanje preslikane dokumentacije nikad ne prijavljuju djelimično uspješno učitavanje. |
| `W9.60` | `BA-docs-05` (P2) | [Artefaktu nedostaju verzija sheme, SHA izgradnje, sažetak/potpis po datoteci i revizija u API-ju](audits/42-docs.md) | Testovi izmjene i zastarjelosti artefakta za verziju, SHA izgradnje, sažetke/potpis po datoteci i API reviziju. |
| `W9.61` | `BA-docs-06` (P2) | [Slug manifesta se ne provjerava prije spajanja putanje/čitanja datoteke; izbor korijena ima više prešutnih rezervnih putanja](audits/42-docs.md) | Testovi prolaska izvan korijenske putanje i izbora korijena odbijaju nevažeći slug prije pristupa datotečnom sistemu. |
| `W9.62` | `BA-docs-07` (P2) | [Manifest, stranice, prijevodi, ukupni bajtovi i rad pri pokretanju nemaju čvrsta ograničenja](audits/42-docs.md) | Veliki skupovi manifesta, stranica, prijevoda i ukupnih bajtova potvrđuju ograničeno vrijeme pokretanja i memoriju. |
| `W9.63` | `BA-docs-08` (P2) | [Ocjena pretrage/izvod obrađuje ograničeni sadržaj prije provjere dozvola](audits/42-docs.md) | Testovi autorizacije prije pretrage/izvoda potvrđuju da ograničeni tekst ne utiče na vidljive rezultate, ocjenu ni isječke. |
| `W9.64` | `BA-docs-09` (P2) | [Pretraga linearno prolazi cijeli sadržaj bez ograničenja učestalosti ili indeksa koji uvažava dozvole](audits/42-docs.md) | Testovi cijelog korpusa, ograničenja učestalosti i indeksa pretrage potvrđuju ograničenu indeksiranu pretragu s filtriranjem prema dozvolama. |
| `W9.65` | `BA-docs-10` (P2) | [Sigurnost sirovog Markdowna zavisi od neversioniranog ugovora sanitizacije/CSP-a na korisničkoj strani](audits/42-docs.md) | Ugovorni testovi preglednika, CSP-a i sanitizacije za zlonamjeran Markdown i neusklađene verzije; nema izvršivog sadržaja. |
| `W9.66` | `BA-docs-11` (P3) | [Pretraga nema jezički indeks; EN navigacija/stranica i BS pretraga nisu usklađene](audits/42-docs.md) | Testovi jezičkog indeksa potvrđuju usklađenost BS/EN navigacije, pronalaska stranice i pretrage. |
| `W9.67` | `BA-docs-12` (P3) | [`englishTitle` se koristi i kada datoteka prijevoda nije učitana](audits/42-docs.md) | Test nedostajućeg/neučitanog prijevoda potvrđuje da se `englishTitle` ne prikazuje kao neželjena zamjena. |
| `W9.68` | `BA-docs-13` (P3) | [`total` u pretrazi predstavlja broj nakon izdvajanja stranice, a ne ukupan broj pogodaka](audits/42-docs.md) | Test straničenja/API-ja potvrđuje da je `total` ukupan broj pogodaka prije izdvajanja stranice. |
| `W9.69` | `BA-docs-14` (P3) | [Ručno korištenje `parseInt` prihvata djelimične vrijednosti poput `10junk`; nema DTO-a za pretragu](audits/42-docs.md) | Strogi testovi DTO-a odbijaju djelimične cijele brojeve (`10junk`, decimale, prekoračenje) i nevažeće vrijednosti straničenja. |
| `W9.70` | `BA-docs-15` (P3) | [Jedan od četiri skupa testova blokiran je pri prevođenju; nedostaju dokazi za uloge po opsegu, sigurnost manifesta, opterećenje i E2E](audits/42-docs.md) | Odblokirati sva četiri skupa testova; testovi uloga po opsegu, sigurnosti manifesta, opterećenja i E2E-a u pregledniku moraju proći u odgovarajućem okruženju. |

## 8. Faza 6 — Val 8 (148 nalaza, plan paket prvi)

`W8.0` = **W8 plan paket** vođen zavisnostima (§12 master plana to i traži): owner po modulu, tačna BA ID lista, W2/W3/W4 preduvjeti, migracijski/rollback plan, integration/E2E dokaz. Zatim moduli, **P1 → P2 → P3, ID rastuće**:

| Red | Modul                                                        | Otvoreno (P1/P2/P3) | Zašto taj red                                                             |
| --- | ------------------------------------------------------------ | ------------------: | ------------------------------------------------------------------------- |
| 1   | [`33 — policy-packs`](audits/33-policy-packs.md)             |          19 (7/9/3) | sigurnosne politike se primjenjuju prije nego instalacija dobije „accept” |
| 2   | [`35 — directory-sync`](audits/35-directory-sync.md)         |         23 (8/11/4) | najviše P1; traži OU/groups semantiku iz Vala 2 (zato poslije Vala 2)     |
| 3   | [`34 — service-onboarding`](audits/34-service-onboarding.md) |         20 (7/10/3) | 7 P1, naslanja se na policy packs                                         |
| 4   | [`36 — teams`](audits/36-teams.md)                           |         20 (6/10/4) | vanjski kanal, traži isti scope model                                     |
| 5   | [`37 — edge-extension`](audits/37-edge-extension.md)         |         21 (7/10/4) | 7 P1, ali traži Teams/onboarding ugovore                                  |
| 6   | [`31 — install`](audits/31-install.md)                       |         21 (6/11/4) | instalacija se ocjenjuje zadnja u valu jer troši sve prethodno            |
| 7   | [`32 — setup-checklist`](audits/32-setup-checklist.md)       |          11 (0/7/4) | nema P1; prati instalacione korake                                        |
| 8   | [`38 — branding`](audits/38-branding.md)                     |          13 (0/8/5) | nema P1; kozmetika + cache/asset semantika                                |

## 9. Faze 7–8 — Val 10 i Val 11 (bez novih BA ID-eva)

**Val 10 (`W10.x`)** — CLI, data-repair, migration closure: koristi target-fingerprint/operator-audit framework iz `BA-xcut-25` (W1.x) i redakcijski ugovor iz change-log paketa (W3.x). Paketi: migration closure dokument + linter gate, data-repair komande sa dry-run i audit tragom, CLI target guard testovi, seed client konsolidacija (`BA-xcut-32`).

**Val 11 (`W11.x`)** — završni gate: (1) pun regression (noćni + dispatch bez `specs`), (2) recovery drill (Redis restart, DB failover, worker restart) sa dokazom, (3) rescore svih 44 audita, (4) acceptance/release zapis u `docs/backend/audits/HANDOFF.md`.

## 10. Acceptance gateovi po valu

| Val    | Gate                                                                                                                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **1**  | `44 — xcut` **17/17**; migration linter i readiness/rate-limit ugovori izvršni u CI-ju; CLI target guard test; pun Jest zelen                                                                                |
| **2**  | `01–06, 09` **63/63**; cross-module scope parity test (isti akter, ista OU → isto odobrenje kroz users/OU/groups/RBAC); revokacija sesije dokazana kroz najmanje jedan E2E; runovi zeleni                    |
| **3**  | `07, 10, 11, 30, 43` **86/86**; change-log redaction allowlist test; config apply/rollback parity; privacy retention matrica; SIEM delivery/backlog garancija (uz dokumentovanu granicu za vanjski endpoint) |
| **9**  | `39–42` **71/71**; alert/recovery runbook dokaz i više-instancni dokaz (ili dokumentovana granica)                                                                                                           |
| **8**  | `31–38` **148/148**; install wizard E2E (51/52/53) po odluci o resetu baze; directory-sync integration test; Teams/extension contract testovi                                                                |
| **10** | migration closure zapis + dry-run/audit dokaz za svaku data-repair komandu                                                                                                                                   |
| **11** | pun zelen regression + recovery drill + rescore + potpisan acceptance                                                                                                                                        |

## 11. Odobrenja i blokade (prije početka paketa)

| Tema                                              | Paket                               | Šta treba prije početka                                                   |
| ------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------- |
| Envelope encryption secreta u postavkama          | `W3.24` (`BA-settings-01`)          | odobrenje migracije + upravljanje ključem (env/KMS) i plan rotacije       |
| Config-versioning lock/CAS                        | `W3.27` (`BA-config-versioning-04`) | odobrenje migracije (unique/partial index na ACTIVE) + rollout            |
| Change-log redakcija/retention                    | `W3.16` (`BA-clog-05`)              | odluka o retention periodu i allowlisti polja                             |
| Multi-instance dokaz (realtime, Redis revokacija) | `W2.15`, W9 paketi                  | druga instanca u testnom okruženju ili dokumentovana granica              |
| Vanjski SIEM endpoint                             | `W3.21`–`W3.23`                     | potrošni endpoint za test; bez njega dokaz je lokalni mock i tako se piše |
| Install wizard E2E (51/52/53)                     | W8 paketi (`31 — install`)          | odluka: reset baze ili `--include-step-markers`                           |

## 12. Ledger (ažurira se u istom commitu kao paket)

Ovaj odjeljak je **živi handoff**, ne historijski dnevnik. Detaljne CI trijaže i zapisi svih ranijih paketa sačuvani su u [EXECUTION-PLAN-HISTORY.md](EXECUTION-PLAN-HISTORY.md). Kanonski tehnički acceptance svakog nalaza ostaje u njegovom implementacijskom closeoutu i izvornom auditu.

| Stavka | Trenutno stanje | Sljedeći korak / dokaz |
|---|---|---|
| Val 9 | **19/71 zatvoreno; 52 otvorena** (8 P1 / 30 P2 / 14 P3) | Zbir potvrđuje [generisani plan](backend-findings-plan.json) i `npm run audit:traceability`. W9.13–W9.18 su zatvoreni; paketi 508–513 nose detaljne dokaze. |
| Posljednji zatvoren paket | W9.18 — `BA-obs-04` (P1) | PR #256 merged kao `823a1fda2feac723de18b2237d47b846a0e7167a`; full push CI `52267845816` attempt 3 passed, E2E 28/28. Izolovani spec 64 `52277687167` 1/1; selektovani skup `52278310244` 21/21. Korisnik je izričito prihvatio W9.17/W9.18; deploy-wait u oba dispatcha bio je `skipped`, pa se merge-SHA izvršenje ne tvrdi. [Paket 513](implementation/513-w918-ba-obs-04-support-bundle-step-up-approval.md). |
| Aktivni paket | **Nijedan — W9.19 još nije započet** | Sljedeći je W9.19 — `BA-obs-05` (P2). Obavezna Faza 0 je pending; ne počinjati implementaciju dok se ne provjeri i zabilježi svježi baseline i ne klasifikuju relevantni crveni nalazi. Koristiti CI selector koji preskače install-wizard specove i ne resetovati bazu. |
| Sljedeći paket nakon zatvaranja | **W9.20 — `BA-obs-06` (P2)** | Početi tek nakon zatvaranja W9.19; redoslijed W9 paketa ostaje obavezan. |
| Ostali valovi | Redoslijed i paketne definicije iz §§3–9 ostaju aktivni | Izvor statusa nalaza je JSON plan; detaljna historija je u arhivi. |

**Pravilo održavanja:** svaki novi paket ažurira ovaj kratki handoff i dodaje detaljni zapis u [EXECUTION-PLAN-HISTORY.md](EXECUTION-PLAN-HISTORY.md) u istom commitu s kodom, auditom, registrom i implementacijskim closeoutom. Ne kopirati CI logove ni dugačke retrospektive nazad u ovaj koordinacijski plan.

## 13. Šablon izvještaja nakon svakog paketa

**Jezik:** izvještaj piši na bosanskom, osim ako korisnik izričito zatraži drugi jezik. Tehničke nazive, komande, identifikatore i citirane izlaze zadrži u izvornom obliku gdje je potrebno.

```
## <Paket> — <BA-nalaz> (<P>): <naslov>
Nalaz:      <šta je bilo pokvareno/nedokazano>
Promjena:   <kod; bez čega bi test pao>
Dokaz:      unit <n>, integration <n>, E2E <spec>, build/eslint/wiring/traceability <brojevi>
CI:         push <id> ✓, PR <id> ✓, E2E dispatch <id> ✓
Docs:       <audit §, paket NNN, registar, master plan, plan + EXECUTION-PLAN-HISTORY.md>
Rizik:      <šta ostaje otvoreno i zašto>
Sljedeći paket: <ID> (BA-<nalaz>) — <razlog u jednom redu>
```
