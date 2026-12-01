# Backend audit 09 — `security`

**Status:** audit završen  
**Datum:** 2026-10-22  
**Rizik modula:** kritičan  
**Baseline ocjena:** **6,00/10**  
**Nalazi:** 3 P1, 6 P2, 2 P3

## 1. Executive summary

Modul ima dobru osnovnu podjelu odgovornosti i pravilno štiti administrativne read/write rute session autentikacijom i `SUPER_ADMIN` ulogom. Passkey assertion zahtijeva user verification, challenge i confirmation marker su vezani za registry session i purpose, marker se atomski troši, rate-limit vrijednosti imaju bounds i cross-field validaciju, a sigurnosni journal i metrike ne izlažu sirove IP/e-mail podatke.

Baseline ipak ostaje **6,00/10**. Najkritičnije je da promjena login rate-limit zaštite prolazi bez dodatne potvrde identiteta kada SuperAdmin nema TOTP i nema passkey marker, iako servisni komentar i korisnički tok obećavaju obavezan step-up. Emergency bulk password reset prvo postavlja flagove, zatim opoziva sesije po korisniku; kvar registryja ostavlja već označenom računu aktivnu sesiju, vraća HTTP 200 i nema durable retry manifest. Za privilegovane promjene zasebni auth audit zapisi su best-effort i mogu potpuno nestati.

Nema P0: osnovni route guardovi nisu zaobiđeni i nije pronađeno direktno cross-user/cross-role čitanje. Tri P1 nalaza zahtijevaju prvu implementacijsku fazu nakon završetka kompletnog backend audita; sada se popravke ne implementiraju.

## 2. Scope i inventar

Direktna produkcijska površina:

- 9 produkcijskih TypeScript fajlova, 999 LOC;
- 5 kontrolera, 3 servisa i 1 Nest modul;
- 6 direktnih spec fajlova;
- zavisnosti: `authentication`, `authorization`, `audit-log`, `settings`, `security-audit-webhook` i principal-context infrastruktura.

Pregledani tokovi:

- `SecurityIdentityController` + `IdentityPasskeyService`;
- `SecurityRateLimitsController` + `SecurityRateLimitsService`;
- `BulkPasswordResetController` + `BulkPasswordResetService`;
- `SecurityAuditLogController`;
- `SecurityMetricsController`;
- challenge store, passkey credential verifier, session registry, MFA, rate-limit config/loader, settings batch write i audit repository;
- E2E 37, 39, 46 i 47.

Van scopea detaljne ocjene, ali pregledano na granici: kriptografska ispravnost kompletnog audit chaina je u [auditu 08](08-audit-log.md), a delivery webhooka će biti ocijenjen u modulu 10.

## 3. Arhitektura i lifecycle tokovi

### 3.1. Passkey step-up

1. Session guard učitava principal i registry `sid`; legacy token bez `sid` je odbijen.
2. Caller šalje opciono `purpose`; kontroler ga trimuje, ali ga ne mapira na server-side action registry.
3. `start` učitava korisnikove credential ID-jeve i RP konfiguraciju, generiše challenge sa `userVerification: required` i sprema ga pod session/purpose ključem.
4. `verify` troši challenge i zajedničkom credential servisu predaje korisnika, assertion, RP, UV zahtjev i IP.
5. Nakon uspjeha kreira se marker TTL-a 120 sekundi pod istim session/purpose ključem.
6. Potrošač koristi atomski `consume`; marker je single-use.

Session i purpose isolation su dobri. Slabost je da javni endpoint dozvoljava svakom autentificiranom calleru proizvoljan purpose do 64 znaka, uključujući interne privilegovane purpose vrijednosti, a marker ne sadrži actor/role epoch niti se pri potrošnji ponovo provjerava credential status.

### 3.2. Rate-limit konfiguracija

GET vraća efektivnu konfiguraciju i bounds. PUT prvo validira svako integer polje i dvije cross-field invarijante, zatim pokušava potrošiti passkey marker. Ako markera nema, TOTP se provjerava samo kada je MFA već omogućen. Kod MFA-disabled SuperAdmina tok direktno prelazi na settings batch — fail-open identitetska potvrda.

`SettingsService.setSettingValues` atomarno zapisuje osam vrijednosti, verzije i razlog. Login limiter ih učitava po zahtjevu i na grešku koristi sigurnije default vrijednosti. Zasebni `auth.rate_limits_changed` audit nije u istoj transakciji i greška se guta.

### 3.3. Bulk password reset

Servis strogo zahtijeva purpose-scoped passkey marker ili važeći TOTP; bez oba faktora odbija poziv. Lista obuhvata aktivne lokalno upravljane, neanonymizirane račune sa lokalnim hashom, bez directory/Entra identiteta, pa u memoriji izuzima sve SuperAdmin račune.

Nakon toga jedan `updateMany` postavlja `mustChangePassword`, ali zasebna petlja opoziva sesije. Greška jednog korisnika se broji i obrada nastavlja; cache invalidacija i zbirni audit su best-effort. Operacija je idempotentna za flag i ponovnim ručnim pozivom može ponovo pokušati revokaciju, ali nema durable work itema, automatskog retryja ni statusa koji sprječava HTTP 200 dok kompromitovana sesija ostaje aktivna.

### 3.4. Security journal, metrike i webhook status

Journal je globalni SuperAdmin view nad postojećim audit repozitorijem i repository query je fiksiran na `auth.*`; caller ne može proširiti action namespace. `userId` pokriva target ili actor semantiku, rezultat je cursor-paginiran i `no-store`.

Metrics endpoint vraća samo agregatne minute/count vrijednosti (`login-429`, account delay, MFA failure, HIBP skip). Webhook status vraća agregatni status/counter/time model bez URL-a i tajne. Oba endpointa su SuperAdmin-only i `no-store`.

## 4. API/guard/scope matrica

| Ruta                                     | Guard/uloga             | Scope                       | Step-up                               | Bilješka                  |
| ---------------------------------------- | ----------------------- | --------------------------- | ------------------------------------- | ------------------------- |
| `POST /security/identity/passkey/start`  | session                 | vlastiti principal/session  | početak passkey                       | purpose bira klijent      |
| `POST /security/identity/passkey/verify` | session                 | vlastiti principal/session  | UV passkey assertion                  | izdaje 120 s marker       |
| `GET /security/rate-limits`              | session + `SUPER_ADMIN` | globalno                    | ne                                    | bounds + effective config |
| `PUT /security/rate-limits`              | session + `SUPER_ADMIN` | globalno                    | passkey ili TOTP samo ako MFA enabled | MFA-disabled fail-open    |
| `POST /security/bulk-password-reset`     | session + `SUPER_ADMIN` | svi eligible lokalni računi | obavezan passkey/TOTP                 | SuperAdmini izuzeti       |
| `GET /security/audit-log`                | session + `SUPER_ADMIN` | globalni `auth.*`           | ne                                    | bounded `take`, cursor    |
| `GET /security/metrics/last-hour`        | session + `SUPER_ADMIN` | globalni agregat            | ne                                    | bez PII                   |
| `GET /security/metrics/audit-webhook`    | session + `SUPER_ADMIN` | globalni agregat            | ne                                    | bez adrese/tajne          |

Horizontalna eskalacija nije pronađena: passkey challenge/marker su vezani za session, assertion verifier prima isti subject, a drugi session istog korisnika ne može trošiti marker. Vertikalni guardovi postoje na svim administrativnim rutama. Preostali vertikalni rizik je capability marker koji se može unaprijed mintati za privilegovani purpose bez role/authorization epoch veze, te no-MFA step-up bypass na rate-limit writeu.

## 5. Validacija, stanje i transakcije

- Rate-limit polja su integer-only i bounded; max delay ne može biti manji od base delay, a account delay threshold ne može biti iznad IP thresholda.
- Osam setting vrijednosti zapisuje se u jednom settings batchu; auth audit je izvan batcha.
- Loader fail-safe koristi default na nečitljivoj/nevalidnoj vrijednosti.
- Bulk reset eligibility i role exclusion nisu zaključani sa updateom; role/identity stanje može se promijeniti između `findMany` i `updateMany`.
- Bulk flag, session revocation, principal cache i aggregate audit nisu jedna atomic/durable saga.
- Bulk odgovor ima samo zbirni `failedUsers`; nema operation ID, failed target manifest ni status endpoint.
- Journal `take` je bounded; `cursor`, `action` i `userId` nemaju maksimalnu dužinu.
- Passkey purpose ima samo maksimalnu dužinu, bez enum/allowliste i minimalnog character ugovora nakon trimovanja.

## 6. Sigurnost, privatnost i privilege escalation

Pozitivne kontrole uključuju UV-required passkey, single-use challenge/marker, session binding, TOTP fallback, SuperAdmin guard, no-store odgovore i agregatnu privatnost. Assertion payload ne završava u security audit metadata.

Napadački/incident scenariji:

- ukradena aktivna sesija MFA-disabled SuperAdmina može promijeniti zaštitu login endpointa bez novog dokaza prisustva;
- registry outage tokom emergency reseta ostavlja dio starih sesija aktivnim iako je account flag već promijenjen;
- klijent može unaprijed dobiti marker za `rate-limits-change` ili `bulk-password-reset`; naknadna role promjena u dvominutnom prozoru nije vezana za marker;
- uklanjanje/revokacija credentiala nakon assertiona ne invalidira već kreiran marker;
- konkurentna dodjela SuperAdmin uloge između bulk selekcije i updatea može zahvatiti račun koji politika namjerava izuzeti;
- dugi journal string filteri mogu nepotrebno opteretiti parser/DB i stvarati volumetrijski abuse na privilegovanoj ruti.

## 7. Async/integracije i operativnost

Modul nema vlastiti queue/worker. To je prihvatljivo za kratke passkey i settings tokove, ali nije dovoljno za fleet-wide emergency revokaciju. Bulk reset treba durable operation state, per-target idempotency/retry i jasan terminalni `PARTIAL/FAILED/SUCCEEDED` status.

Postoje warning logovi za bulk revocation/cache kvar, ali bez operation ID-a i target-safe korelacije. Rate-limit audit kvar nema log ni metric. Nema metrike za step-up reject/bypass branch, marker consume race, bulk partial/retry backlog ili auth-audit write failure. Webhook delivery operativnost ostaje za modul 10.

## 8. Testovi i izvršeni gateovi

### 8.1. Postojeći dokazi

Direktni specovi pokrivaju:

- passkey UV, no-credential, assertion failure, RP failure, purpose/session isolation i single-use;
- rate-limit bounds, cross-field validaciju, passkey/TOTP i settings batch;
- bulk eligibility, SuperAdmin izuzeće, idempotency, revocation, partial count, privacy-clean audit i swallowed cache/audit failure;
- (W2.23) bulk durable blok u transakciji po targetu, registry outage sa iskrenim `PARTIAL` (202), rollback fault
  jednog targeta, PostgreSQL integracija za sva tri slučaja i controller 200/202 ugovor;
- controller guard metadata, journal mapping i metric/status odgovore.

E2E 37/39 dokazuju session/MFA/revocation osnove; E2E 46 pravi realnu WebAuthn ceremoniju virtualnim authenticatorom; E2E 47 dokazuje UI update, bounds, identity dialog, primjenu limita bez restarta, 429 i metric. Ne pokrivaju MFA-disabled SuperAdmin rate-limit write, caller-controlled privileged purpose, role/credential epoch, bulk registry outage recovery, konkurentnu role promjenu ni audit outage.

### 8.2. Lokalni rezultat

Izvršeno:

```bash
cd backend
npx jest --runInBand --runTestsByPath $(find src/modules/security -name '*.spec.ts' -print | sort)
```

Rezultat: **6/6 suiteova compile-blocked, 0 testova izvršeno**. Uzrok je nedostajući `src/generated/prisma/client`, pa `PrismaService` nema generated modele (`user`, `userPasskeyCredential`, `appSetting`, `auditLog`, `$executeRaw`). Ovo je environment-blocked, nije test failure niti pass.

Širi regex poziv `npx jest --runInBand src/modules/security` uključio je i prefiksni sibling `security-audit-webhook`: 1/8 suiteova prošao, 7 compile-blocked, 5/5 izvršenih testova prošlo. To nije direktni security suite rezultat.

Korisnik je potvrdio prolaz kompletne aktuelne CI/Playwright kolekcije 01–56. Taj dokaz potvrđuje postojeće scenarije, ali ne zatvara novootkrivene negativne/race scenarije.

## 9. Pozitivni nalazi

1. Sve administrativne rute imaju session + role guard i eksplicitni SuperAdmin zahtjev.
2. Legacy token bez registry session ID-ja ne može koristiti passkey marker.
3. Passkey assertion zahtijeva user verification i verifier veže assertion za subject/RP/challenge.
4. Challenge i confirmation marker su purpose/session scoped i single-use.
5. Bulk reset strožije fail-closed odbija administratora bez dostupnog drugog faktora.
6. Bulk reset ne zapisuje niti generiše password/hash i filtrira directory/anonymized račune.
7. Rate-limit scalar bounds, cross-field pravila i batch settings write su centralizovani.
8. Loader na settings kvar koristi poznati default umjesto proizvoljno slabije vrijednosti.
9. Journal repository čvrsto ograničava namespace na `auth.*` i koristi cursor paginaciju.
10. Metrics/webhook status su agregatni, SuperAdmin-only i `Cache-Control: no-store`.
11. Bulk audit metadata sadrži samo zbirne countove.

## 10. Registar nalaza

| ID             | Severity | Nalaz                                                      | Status   |
| -------------- | -------- | ---------------------------------------------------------- | -------- |
| BA-security-01 | P1       | MFA-disabled SuperAdmin mijenja rate limite bez step-upa   | zatvoreno |
| BA-security-02 | P1       | Bulk reset ostavlja aktivne sesije nakon parcijalnog kvara | zatvoreno (W2.23) |
| BA-security-03 | P1       | Privilegovani auth audit je best-effort i može nestati     | zatvoreno (W2.24) |
| BA-security-04 | P2       | Klijent sam mintuje capability purpose                     | zatvoreno (W2.48, [387](../implementation/387-w248-step-up-purpose-registry.md)) |
| BA-security-05 | P2       | Marker nije vezan za credential/authorization epoch        | zatvoreno (W2.49, [388](../implementation/388-w249-step-up-marker-epochs.md)) |
| BA-security-06 | P2       | Bulk eligibility ima TOCTOU sa role/identity promjenom     | zatvoreno (W2.50, [389](../implementation/389-w250-bulk-reset-eligibility-lock.md)) |
| BA-security-07 | P2       | Bulk nema durable operation/retry manifest                 | zatvoreno (W2.51, [390](../implementation/390-w251-bulk-reset-durable-manifest.md)) |
| BA-security-08 | P2       | Journal identifikatori nemaju maksimalne granice           | zatvoreno (W2.52, [391](../implementation/391-w252-journal-query-bounds.md)) |
| BA-security-09 | P2       | Kritične concurrency/failure grane nemaju test dokaz       | zatvoreno (W2.53, [392](../implementation/392-w253-critical-branch-evidence.md)) |
| BA-security-10 | P3       | Step-up start nema zaseban abuse limit                     | zatvoreno (W2.65, [407](../implementation/407-w265-ba-security-10-step-up-budget.md)) |
| BA-security-11 | P3       | Failure observability nema korelaciju/metrike              | zatvoreno (W2.66, [408](../implementation/408-w266-ba-security-11-failure-observability.md)) |

## 11. Detaljni nalazi

### Implementacijski status Vala 2 / W2.4 (2026-10-24)

`BA-security-01` je zatvoren na SHA `8206056d810e4cab0ab629cd96831309c11b66d0`, CI `40122665418`. Rate-limit i bulk emergency tok sada koriste isti `StepUpPolicyService`: persisted caller mora biti aktivan local-only SuperAdmin, passkey marker je purpose-scoped i single-use, a bez markera je obavezan TOTP/recovery faktor. Expired/replayed marker, nepostojeći faktor, non-local caller i marker-store greška završavaju fail-closed prije mutacije. Real-PostgreSQL integration test potvrđuje non-local emergency odbijanje.

Preostali durable bulk operation, audit atomarnost, authorization epoch, TOCTOU, abuse-limit i observability nalazi ostaju otvoreni.

### BA-security-01 — MFA-disabled SuperAdmin mijenja rate limite bez step-upa

**Severity/status:** P1, otvoreno.  
**Dokaz:** `SecurityRateLimitsService.update`; kada marker ne postoji i `mfaService.isEnabled` vrati `false`, verifier se preskače i settings write se izvršava.  
**Uticaj/root cause:** ukradena već autentificirana sesija može oslabiti login zaštitu bez svježeg dokaza identiteta; uslov je implementiran kao opcioni fallback umjesto obavezne disjunkcije.  
**Korekcija:** identičan fail-closed policy kao bulk reset: passkey ili validan TOTP, a bez faktora eksplicitni `IDENTITY_CONFIRMATION_REQUIRED`; razmotriti obaveznu MFA politiku za SuperAdmin.  
**Acceptance:** service/controller/E2E test dokazuje 401/403 i nula settings/audit writeova za no-factor caller.  
**Owner/veličina/zavisnosti:** security + authentication, S; BA-authentication MFA policy.

### BA-security-02 — Bulk reset ostavlja aktivne sesije nakon parcijalnog kvara

#### Implementacijski status Vala 2 / W2.23 (2026-10-29)

- Novi red u `BulkPasswordResetService.execute`: **durable blok prvi, po targetu, u jednoj transakciji**
  (`mustChangePassword` kondicionalno → `tokensInvalidBefore = now` + `exceptJti = null` → `UserSession` revokacija
  sa `revokedReason='admin'` i akterom). Tek poslije commita ide Redis akcelerator (`sessionRegistry.revokeAll`),
  i to samo za targete čiji je blok commit-ovan.
- Registry kvar više ne ostavlja upotrebljiv račun: cutoff i `revokedAt` su već u bazi (**enforcement blokira
  principal prije registry cleanup-a**), a propust akceleratora se broji kao `pendingUsers`.
- Per-target stanje i retry: `failedUsers` (blok nije commit-ovan ⇒ rollback cijelog targeta, račun ostaje
  upotrebljiv do ponovnog runa) nasuprot `pendingUsers` (blokiran, akcelerator čeka). `status: 'COMPLETE' |
  'PARTIAL'`; `PARTIAL` ⇒ **HTTP 202**, nikad `200`.
- Bulk reset **ne** briše MFA (prinudna promjena lozinke nije izmjena identiteta) — W2.22 `cutAccountCredentials`
  se ovdje ne koristi.
- Dokaz: unit 14 testova (uključuju registry outage, fault/rollback targeta i idempotentni repeat) + controller
  3 testa (200 vs 202) + **novi PostgreSQL integracijski spec (3 slučaja)**; E2E `37` tvrdi konzistentnost
  `status`-a sa brojačima. U istom paketu registrovan je i W2.22 boundary integration spec u izolovani runner
  (do tada ga CI nije izvršavao) uz guard koji takav propust sprječava.
- Dokaz u CI-ju: PR run `45876845930` — `Backend PostgreSQL + Redis integration` zelena sa oba nova
  integraciona spec-a, E2E 27/27; push run `45876839098` zelen sa integracijom `skipped` (gate je PR).
- Detalj isporuke: `docs/backend/implementation/357-w223-ba-security-02-bulk-reset-durable-block.md`.

**Severity/status:** P1, zatvoreno (W2.23).  
**Dokaz:** `updateMany` flagova prethodi per-user `sessionRegistry.revokeAll`; exception samo povećava `failedUsers`, a HTTP odgovor ostaje 200.  
**Uticaj/root cause:** upravo tokom incidenta kompromitovana postojeća sesija može nastaviti raditi; DB flag i registry side effect nemaju fail-closed/durable koordinaciju.  
**Korekcija:** durable operation/outbox, per-target stanje i retry; response `202`/operation status ili eksplicitni non-success za parcijalno stanje; enforcement sloj treba blokirati flagged principal i prije registry cleanup-a.  
**Acceptance:** injected registry outage ostavlja target odmah neupotrebljivim ili durable pending retry koji konvergira; nema lažnog terminalnog uspjeha.  
**Owner/veličina/zavisnosti:** security + authentication/session registry, L.

### BA-security-03 — Privilegovani auth audit je best-effort i može nestati

#### Implementacijski status Vala 2 / W2.24 (2026-10-29)

- Odluka je **durable-accept**, eksplicitno: privilegovana akcija se **nikad** ne obara zbog audit problema, ali se
  događaj **nikad** ni ne gubi prećutno. Namjera (`audit.privileged` u postojećem transactional outboxu, bez nove
  šeme) se upisuje u **transakciji pozivaoca** (`recordWithinTransaction`), pa se commit-uje ili nestaje zajedno sa
  promjenom koju opisuje; standalone put (`record`) prvo commit-uje namjeru pa odmah pokuša dostavu.
- Dostava upisuje audit red i `SUCCEEDED` markicu u **jednoj** transakciji (`dispatchOneTransactionally`), pa poslije
  oporavka postoji **tačno jedan** koreliran zapis — replay gotovog intenta ne pravi drugi. Crash vraća i jedno i
  drugo, pa handler ne mora biti idempotent.
- Idempotency key je dio događaja: `action:entityId:uuid` po defaultu, ili eksplicitan (`bulk-password-reset:` sa
  brojevima runa). Dva poziva sa istim ključem = jedan događaj.
- `record()` vraća `delivered | pending | unavailable` umjesto da proguta grešku: poziv na rate-limits, bulk reset i
  account-security put izloguje `pending`/`unavailable`. Dead letter je `privileged_audit_dead_letter` u logu.
- Alarm/reconciliation: `PrivilegedAuditService.health()` (pending/processing/deadLetter/najstariji + `stale` >
  5 min) i `GET /security/metrics/privileged-audit` (SUPER_ADMIN, `Cache-Control: no-store`), plus red u
  „Nadzor” kartici. Timer (2 s) drenira sa outbox backoff-om; `replayDeadLetter` ostaje operaterov alat.
- Dokaz: unit 11 (outcome ugovor, key, dedupe, health) + **novi PostgreSQL integracijski spec (4 slučaja)**:
  outage → `pending` bez zapisa → oporavak → **tačno jedan** zapis (drugi `deliverPending` ne dodaje ništa); dedupe;
  commit/rollback namjere sa caller transakcijom; `degraded` za dead letter i za stale intent. Uz to dva nova
  `dispatchOneTransactionally` slučaja u outbox integration specu (rollback side effect-a, atomski commit).
- Detalj isporuke: `docs/backend/implementation/358-w224-ba-security-03-privileged-audit-outbox.md`.

**Severity/status:** P1, zatvoreno (W2.24).  
**Dokaz:** rate-limit i bulk `audit` hvataju sve greške; bulk nema garantovan zbirni događaj, a rate-limit auth događaj nije u settings transakciji.  
**Uticaj/root cause:** forenzički trag kritične promjene ili emergency akcije može izostati baš kada audit storage zakaže. Postojeći settings/session zapisi nisu ekvivalentan kompletan aggregate auth događaj.  
**Korekcija:** transactional outbox/durable pending audit sa idempotency keyem; alarm i reconciliation; definisati da li kritični write fail-closed ili durable-accept.  
**Acceptance:** audit outage ne gubi događaj; nakon oporavka tačno jedan koreliran zapis postoji.  
**Owner/veličina/zavisnosti:** security + audit-log, M/L; BA-audit-log-03/06.

### BA-security-04 — Klijent sam mintuje capability purpose

**Severity/status:** P2, zatvoreno (W2.48, [387](../implementation/387-w248-step-up-purpose-registry.md)).  
**Dokaz:** oba identity DTO-a prihvataju proizvoljan trimovan string do 64 znaka; nema server-side enum/intent issuance.  
**Uticaj/root cause:** svaki session može unaprijed mintovati marker za interni privilegovani action purpose; consumer guard trenutno sprječava neposredan bypass, ali capability nije izdat nakon authorization provjere i postaje opasan uz role promjenu ili novi consumer.  
**Korekcija:** server-owned purpose enum i action-specific start endpoint/ticket koji provjerava permission prije challengea.  
**Acceptance:** nepoznat purpose i privilegovani purpose bez aktuelne role su odbijeni; consumer prihvata samo server-issued intent.  
**Owner/veličina/zavisnosti:** security + authorization, M.

### BA-security-05 — Marker nije vezan za credential/authorization epoch

**Severity/status:** P2, zatvoreno (W2.49, [388](../implementation/388-w249-step-up-marker-epochs.md)).  
**Dokaz:** marker value je credential row ID, ali `consumeFreshConfirmation` provjerava samo postojanje; ne provjerava credential status, subject, role/security epoch ili session revocation epoch.  
**Uticaj/root cause:** uklonjen credential ili promijenjena privilegija ne invalidira marker u preostalom TTL-u.  
**Korekcija:** signed/structured marker sa subject, credential ID, issued-at, auth/role epochom; potrošnja atomski provjerava aktuelne epochove ili event invalidira markere.  
**Acceptance:** credential removal, role change i session revocation između verify/consume uzrokuju fail-closed.  
**Owner/veličina/zavisnosti:** security + authentication + authorization, M.

### BA-security-06 — Bulk eligibility ima TOCTOU sa role/identity promjenom

**Severity/status:** P2, zatvoreno (W2.50, [389](../implementation/389-w250-bulk-reset-eligibility-lock.md)).  
**Dokaz:** `findMany` učita role pa ih servis filtrira u memoriji; kasniji `updateMany` filtrira samo ID i flag.  
**Uticaj/root cause:** račun koji u međuvremenu postane SuperAdmin/directory/anonymized može biti označen i sesije opozvane, suprotno dokumentovanoj politici.  
**Korekcija:** eligibility uslov ponoviti u atomskom update/select toku, koristiti transakciju/locking ili eksplicitnu policy snapshot semantiku.  
**Acceptance:** konkurentna role/identity promjena ima determinističan rezultat i nikad ne zahvata zaštićenog SuperAdmina po odabranoj politici.  
**Owner/veličina/zavisnosti:** security + users/RBAC, M.

### BA-security-07 — Bulk nema durable operation/retry manifest

**Severity/status:** P2, zatvoreno (W2.51).  
**Dokaz:** jedini trag parcijalnosti je response count i warning; nema operation ID-ja, target statusa, queuea ili scheduled reconciliationa.  
**Uticaj/root cause:** restart ili gubitak odgovora briše znanje o korisnicima čija revokacija nije uspjela; ručni repeat je nedokazan operativni workaround.  
**Korekcija:** durable operation + per-target hashed/ID state, idempotent worker, retry/backoff/dead-letter i status endpoint/runbook.  
**Acceptance:** restart usred operacije nastavlja rad, a operator vidi terminalni status bez PII curenja.  
**Owner/veličina/zavisnosti:** security + integration queue, L.

### BA-security-08 — Journal identifikatori nemaju maksimalne granice

**Severity/status:** P2, zatvoreno (W2.52).  
**Dokaz:** `cursor`, `action` i `userId` imaju `MinLength(1)`, ali ne `MaxLength`; action regex ograničava prefiks, ne ukupnu veličinu.  
**Uticaj/root cause:** privilegovani ili kompromitovani caller može slati velike query stringove/DB parametre; cursor parser ugovor nije bounded.  
**Korekcija:** razumna poljska i ukupna URL granica, UUID/action schema, signed bounded cursor.  
**Acceptance:** oversized/malformed vrijednosti daju 400 prije repository poziva.  
**Owner/veličina/zavisnosti:** security + audit-log, S.

### BA-security-09 — Kritične concurrency/failure grane nemaju test dokaz

#### Implementacijski status Vala 2 / W2.53 (2026-12-29)

Nalaz je izmjeren prije popravke: infrastruktura (izolovane baze, CI Postgres/Redis job) je već
postojala, a **dvije od sedam grana** su već imale izvršeni dokaz — durable audit (W2.24,
`privileged-audit.integration.spec.ts`, **4** slučaja) i registry recovery (W2.22–23,
`session-revocation.integration.spec.ts`, **6** slučajeva). Preostalih pet je imalo samo dvostruke:
no-MFA gate, marker verify-consume race, purpose/role epoch, bulk TOCTOU i process restart. Dodata su
tri suitea, sva tri registrovana u `integrationSpecs` (bez toga se u CI-ju nikad ne bi pokrenuli):
`security-rate-limits.integration.spec.ts` (**2**), `step-up-marker-race.integration.spec.ts` (**5**,
Redis + PostgreSQL) i dva nova slučaja u `bulk-password-reset.integration.spec.ts` (**5**, sa 3).
No-factor grana sada dokazuje i **odsustvo** stanja (nula `AppSetting` redova, nula audit zapisa);
marker race dokazuje da tačno jedan od dva potrošača pobjeđuje i da se marker troši i kad provjera
padne; TOCTOU slučaj drži grant transakciju otvorenom i čeka da PostgreSQL prijavi lock, pa je ishod
deterministički (`SKIPPED`, račun netaknut); restart piše manifest u stanju mrtvog workera i dovršava
ga `resumePending()` sa **jednim** audit zapisom. Dokazi: sedam real-DB slučajeva prolazi lokalno na
stvarnom PostgreSQL-u 19 sa svih 131 migracija (rate-limits **2/2**, bulk **5/5**), marker suite
**5/5** sa in-memory store-om (Redis grana je CI-only, sandbox nema `redis-server`),
`test:integration-harness` **24/24**, `security` **16 suite / 139 testa**. Detalji:
[392](../implementation/392-w253-critical-branch-evidence.md).

**Severity/status:** P2, zatvoreno (W2.53).  
**Dokaz:** nema testa za no-MFA rate-limit branch, purpose/role epoch, marker verify-consume race, bulk TOCTOU, process restart, durable audit ili registry recovery; lokalno je svih 6 suiteova compile-blocked.  
**Uticaj/root cause:** najrizičnije garancije su komentari i happy-path mockovi, ne izvršeni DB/Redis dokazi.  
**Korekcija:** generated Prisma CI gate, Postgres/Redis integration harness i ciljane race/failure E2E matrice.  
**Acceptance:** navedene grane deterministički prolaze u CI-u sa stvarnim storage adapterima.  
**Owner/veličina/zavisnosti:** QA/platform + security, L.

### BA-security-10 — Step-up start nema zaseban abuse limit

**Severity/status:** P3, otvoreno.  
**Dokaz:** identity start/verify kontroler nema route throttling; autentificirani caller može često prepisivati challenge i pokretati DB/RP rad.  
**Uticaj/root cause:** session compromise ili buggy UI može stvarati load i rušiti paralelne ceremonije istog session/purpose para.  
**Korekcija:** per-session/user bounded start/verify budget i metrike, uz UX-tolerantan limit.  
**Acceptance:** burst prelazi u 429 bez uticaja na druge sesije, normalna WebAuthn ceremonija ostaje funkcionalna.  
**Owner/veličina/zavisnosti:** security + authentication limiter, S/M.

**Status (W2.65, 2026-12-03):** zatvoreno. [`407`](../implementation/407-w265-ba-security-10-step-up-budget.md).
`start` i `verify` troše budžet po **sesiji i purposeu** (`start` 6/60 s, `verify` 4/60 s) preko
`PasskeyChallengeStore.setIfAbsent` (Redis `SET NX EX`), pa dvije instance dijele budžet, a slotovi istječu sa prozorom.
Prekoračenje je `STEP_UP_RATE_LIMITED` → **429** (ne 401), troši se prije čitanja kredencijala, pisanja challengea i
`verifyAssertion`. Novi metric event `step-up-throttled` + pločica u admin kartici; frontend mapira 429 na
`errors.rateLimited`. Dokaz: `step-up-ceremony-budget.spec.ts` **7**, service +2 (**14**), controller +1 (**6**),
`jest security|authentication` **528**, frontend 10 + 5.

### BA-security-11 — Failure observability nema korelaciju/metrike

**Severity/status:** P3, otvoreno.  
**Dokaz:** bulk warning nema operation/request ID ni metric; rate-limit audit catch je potpuno nijem.  
**Uticaj/root cause:** operator ne može pouzdano alarmirati, korelirati ni dokazati oporavak parcijalnog incident toka.  
**Korekcija:** strukturirani event/metric sa ne-PII operation ID-jem, failure classom, backlogom i alert pragom.  
**Acceptance:** injected kvar aktivira metriku/alert i može se pratiti do durable operacije/audit događaja.  
**Owner/veličina/zavisnosti:** security + observability, S/M.

**Status (W2.66, 2026-12-03):** zatvoreno. [`408`](../implementation/408-w266-ba-security-11-failure-observability.md).
Kvarovi sada izlaze kao jedan parseable JSON događaj sa zatvorenom klasom (`securityFailureClasses`), identifikatorima
durable redova (`runId`, `targetId`), `terminal` flagom i `backlog` brojem — bez PII. Bulk reset ima tri klase
(`block-failed`, `block-exhausted`, `accelerator-*`) i metriku `bulk-reset-failures` (pločica na admin kartici), a
degradirani rate-limit audit nosi akciju, aktera i `audit-pending`/`audit-unavailable` uz postojeći privileged-audit
health alert. Dokaz: `security-observability.spec.ts` **5**, bulk service **20**, rate-limits **11**, `jest security`
zeleno, frontend kartica **10**.

## 12. Baseline score

| Presjek                      |   Težina |      Ocjena | Obrazloženje                                                                 |
| ---------------------------- | -------: | ----------: | ---------------------------------------------------------------------------- |
| A. Arhitektura i granice     |      10% |        8,70 | mali, kohezivan modul i reuse zajedničkih servisa                            |
| B. API i ugovori             |      12% |        8,00 | jasne rute/DTO-i; journal length i partial-status dug                        |
| C. Auth/authz/scope          |      15% |        5,00 | dobri guardovi, ali P1 no-MFA step-up bypass                                 |
| D. Poslovna pravila/stanje   |      13% |        6,00 | bounds/idempotency dobri; purpose/epoch i bulk state rupe                    |
| E. Podaci/Prisma/transakcije |      13% |        4,80 | bulk i audit side effecti nisu atomarni/durable                              |
| F. Sigurnost/privatnost      |      12% |        5,50 | jaka agregacija/UV; incident i audit P1 rizici                               |
| G. Async/integracije         |       8% |        5,50 | nema durable bulk retry/outboxa                                              |
| H. Testovi/dokazivost        |      10% |        5,00 | kvalitetni specovi/E2E, ali kritične grane nedostaju i 6/6 lokalno blokirano |
| I. Operativnost/perf.        |       7% |        6,00 | no-store/defaulti dobri; slaba failure observability/abuse zaštita           |
| **Ukupno**                   | **100%** | **6,00/10** | otvoreni P1 cap nije aktivirajući jer ponder već daje nižu ocjenu            |

## 13. Fazni plan popravki

### Faza 0 — reprodukcija i safety net

- Dodati no-MFA rate-limit negativni test, bulk registry/audit outage integration test, purpose/epoch i TOCTOU race testove.
- Osigurati generated Prisma klijent u hermetičkom CI jobu i izvršiti svih 6 direktnih suiteova.
- Ulaz: BA-security-01–11; rollback: samo testovi/fixturei; acceptance: svaki P1 prvo reproduciran.

### Faza 1 — P1 sigurnost i integritet

- Ujednačiti rate-limit i bulk fail-closed identity policy.
- Uvesti durable bulk operation/outbox i immediate enforcement za flagged principal.
- Uvesti durable/idempotent audit delivery za oba privilegovana write toka.
- Migracijski rizik: postojeći UI očekuje sync 200; planirati kompatibilni operation response.
- Rollback: feature flag na novi orchestrator uz zadržavanje strožeg step-upa; nikad rollback na no-factor write.

### Faza 2 — capability i API ugovori

- Server-owned purpose/intent registry, action permission provjera i marker epoch envelope.
- Bounded journal DTO/cursor i eksplicitni partial/operation status model.
- Acceptance: nepoznat/neautorizovan purpose i oversized query fail-fast.

### Faza 3 — podaci i konkurencija

- Atomizovati eligibility policy sa update snapshotom ili lockingom.
- Dodati operation/per-target schema, unique idempotency key, retry state i retention.
- Testirati role/identity promjenu tokom bulk procesa na stvarnom PostgreSQL-u.

### Faza 4 — async/integracije

- Worker retry/backoff/dead-letter/reconciliation za session revoke, cache i audit outbox.
- Definisati ordering: block/flag → revoke → invalidate → audit completion.
- Restart/failover rehearsal i operator retry/runbook.

### Faza 5 — testovi, observability i performanse

- Step-up abuse limiter; structured metrics/logs i alerti.
- Redis atomic consume/concurrency, revoked credential/role epoch, multi-instance settings i large-fleet bulk load testovi.
- E2E 37, 39, 46, 47 plus novi no-MFA, partial/recovery i authorization-intent scenariji.

### Faza 6 — dokumentacija i finalni gate

- Ažurirati API/runbook/threat model i consumer ugovore.
- Pokrenuti lint, build, svih 6 direktnih suiteova, povezane authentication/settings/audit suiteove i E2E matricu.
- Ponoviti audit ocjenu tek na finalnom SHA-u; modul se zatvara samo uz traceability dokaz.

## 14. Rizik, rollback i acceptance

### Rizik implementacije

Najveći rizik je prelazak bulk endpointa sa kratkog sync odgovora na durable operaciju i promjena UI ugovora. Epoch vezivanje može invalidirati aktivne step-up dijaloge, što je sigurnosno prihvatljivo ali mora imati jasan retry UX. Outbox uvodi migraciju i worker ownership. Role locking ne smije stvoriti deadlock sa RBAC writeovima.

### Rollback

- schema se uvodi additive, zatim dual-write, pa worker cutover;
- stari response može privremeno sadržati kompatibilne countove uz novi `operationId`;
- outbox/worker se može pauzirati bez gubitka pending reda;
- marker v2 može čitati samo v2 za privilegovane akcije, dok default identity-confirmation migrira kontrolisano;
- nikad ne vraćati no-MFA fail-open niti brisati pending operacije pri rollbacku.

### Globalni acceptance

1. Svaka rate-limit promjena ima svjež passkey/TOTP dokaz, bez no-factor izuzetka.
2. Bulk akcija nikada ne ostavlja kompromitovanu sesiju efektivno autorizovanom zbog registry kvara.
3. Svaki privilegovani write proizvodi tačno jedan durable, koreliran audit događaj.
4. Purpose izdaje server nakon action authorization provjere.
5. Credential, role i session revocation invalidiraju nepotrošen marker.
6. SuperAdmin exclusion je race-safe i dokumentovano deterministična.
7. Parcijalni bulk rad preživljava restart i konvergira ili završava vidljivim terminalnim failureom.
8. Query, challenge i bulk rad imaju jasne boundove i observability.
9. Svi ciljani unit/integration/E2E testovi prolaze na finalnom SHA-u.

## 15. Traceability

| Nalaz          | Kod/dokaz                            | Test prihvata                            | Faza    |
| -------------- | ------------------------------------ | ---------------------------------------- | ------- |
| BA-security-01 | `SecurityRateLimitsService.update`   | no-factor write fail-closed              | 0–1     |
| BA-security-02 | bulk update + revoke petlja          | registry outage immediate block/recovery | 0–1/3/4 |
| BA-security-03 | `PrivilegedAuditService` + outbox    | audit outage outbox/replay               | 0–1/4   |
| BA-security-04 | identity purpose DTO/controller      | unknown/unauthorized intent              | 0–2     |
| BA-security-05 | confirmation marker/consume          | credential/role/session epoch            | 0–2     |
| BA-security-06 | `listEligibleUsers` + `updateMany`   | concurrent role/identity update          | 0–3     |
| BA-security-07 | bulk response/log-only partial state | restart/retry/dead-letter                | 0–4     |
| BA-security-08 | `SecurityAuditLogQueryDto`           | oversized/malformed 400                  | 0–2     |
| BA-security-09 | 6 specs + E2E 37/39/46/47            | full storage-backed matrix               | 0–6     |
| BA-security-10 | `step-up-ceremony-budget.ts` (per session+purpose slots) | isolated 429 burst test | 0–5  |
| BA-security-11 | `security-observability.ts` (class + run/target + backlog) | structured-event specs + metric tile | 0–5 |

## 16. Konačna audit presuda i otvorene pretpostavke

Modul je arhitektonski razumljiv i ima značajne pozitivne sigurnosne kontrole, ali nije spreman za enterprise incident-response ocjenu iznad 6,00 dok step-up nije bezuslovno fail-closed, emergency revocation durable i audit trag garantovan. Popravke ostaju odgođene do završetka svih 43 modula, cross-cutting audita i konsolidovanog plana.

Pretpostavke:

- Session guard i role guard ponašanje oslanjaju se na završene audite 01–03; ovdje su ponovo provjerene njihove direktne upotrebe, ne cijela implementacija.
- Redis challenge store atomic `consume` je potvrđen pregledom adaptera; distributed failover/eviction nije lokalno integracijski izvršen.
- Korisnikov potvrđeni CI/Playwright prolaz važi za postojeću kolekciju, ne za nove acceptance scenarije.
- Webhook status privacy je pregledan na security read granici; delivery, SSRF, signing, retry i secret lifecycle ocjenjuje modul 10 — `security-audit-webhook`.

## 17. Implementacijski closeout — W2.48 (namjena step-upa je vlasništvo servera)

**Zašto.** `POST /security/identity/passkey/start` i `…/verify` primali su proizvoljan trimovan string
do 64 znaka i pod tim ključem ostavljali challenge i marker (`webauthn:step-ok:<session>:<purpose>`).
Marker jeste bio vezan za sesiju i namjenu, ali je **namjenu birao klijent**: privilegovane namjene
(`bulk-password-reset`, `rate-limits-change`) mogu se koristiti samo na `SUPER_ADMIN` rutama, a
marker se mogao mintovati bez provjere role. Consumer guard je sprječavao trenutni bypass, ali je
capability postajao važeći onog trenutka kad akter dobije rolu — bez nove potvrde identiteta. Uz to je
svaka buduća namjena imala već “javni” ključ.

**Korekcija.** Zatvoreni registar `step-up-purposes.ts` (tri namjene, svaka sa rolama koje traži akcija
koja je troši); `StepUpPurposeService.resolveForSubject` provjerava registar **i** role prije ijednog
Redis upisa — `400 STEP_UP_PURPOSE_UNKNOWN` za nepoznatu namjenu, `403 STEP_UP_PURPOSE_FORBIDDEN` za
nedozvoljenu rolu ili neaktivan subjekt. `IdentityPasskeyService` odbija neregistrovanu namjenu i u
`start`/`verify`, a `consumeFreshConfirmation` za nju vraća `false`; `StepUpPolicyService` prima
`StepUpPurpose` (tip + runtime provjera), pa consumer ne može prihvatiti namjenu izvan registra.
Konstante potrošača i privacy confirmer čitaju registar umjesto literala, a test čita
`frontend/src/services/security-api.ts` i poredi skupove. Nema migracije; Redis format ključa je isti.

**Acceptance.** Nepoznata namjena i privilegovana namjena bez aktuelne role odbijene su **prije**
ceremonije (u spec-u: `start`/`verify` nijednom pozvani), a consumer prihvata samo registrovanu
namjenu. Dokazi: `step-up-purposes.spec` (**4**), `step-up-purpose.service.spec` (**5**),
`security-identity.controller.spec` (**5**), `identity-passkey.service.spec` i
`step-up-policy.service.spec` (+1 svaki), `security` **13 suite / 104 testa**,
`privacy|authentication|app.module|worker.module` **72 suite / 528**.
Detalji: [387](../implementation/387-w248-step-up-purpose-registry.md).

## 18. Implementacijski closeout — W2.49 (marker opisuje stanje koje je potvrdio)

**Zašto.** Marker je bio `sha256("passkey-step-up:<credentialRowId>")`, a potrošnja je pitala samo
postoji li ključ. Uklonjen passkey, promijenjena rola ni deaktiviran račun nisu imali uticaja: marker
je važio do isteka TTL-a (2 minute) i mogao potvrditi privilegovanu akciju koju akter u međuvremenu
više ne smije izvršiti. Ništa nije vezivalo marker za stanje **u trenutku** potrošnje.

**Korekcija.** Marker je verzionisan zapis `{ v, subjectId, credentialRowId, authzVersion, issuedAt }`
(`step-up-marker.ts`). `verify` upisuje aktuelni `User.authzVersion`; `consumeFreshConfirmation` je
sada `(sessionId, purpose, subjectId)` — atomski konzumira ključ, pa poredi zapis sa aktuelnim
stanjem (subjekt aktivan, `authzVersion` nepromijenjen, credential red postoji i pripada subjektu,
marker izdat za tog subjekta). `false` znači „nema dokaza“ (fallback na TOTP), a greška zavisnosti se
propagira i `StepUpPolicyService` je odbija — dvosmislena potrošnja nikad tiho ne pada na drugi
faktor. Stari hash marker je nevažeći (parse ga odbija), pa rolling restart ne produžava dokaz.

**Acceptance.** Uklanjanje credentiala, promjena role i deaktivacija između verify i consume daju
fail-closed; sesijski opoziv ostaje pokriven session guardom jer se potrošnja dešava unutar
autentifikovanog zahtjeva. Dokazi: `step-up-marker.spec` (**4**), `identity-passkey.service.spec`
(**12**), `step-up-policy.service.spec` (**6**), `security-rate-limits`/`bulk-password-reset`
(**24**), `security|privacy|authentication` **84 suite / 636 testova**.
Detalji: [388](../implementation/388-w249-step-up-marker-epochs.md).

## 19. Implementacijski closeout — W2.50 (eligibility se ponavlja pod lock-om)

**Zašto.** `listEligibleUsers` je filtrirao `SUPER_ADMIN` **u memoriji**, a `updateMany` u transakciji
je pitao samo `{ id, mustChangePassword: false }` (pa bezuslovni cutoff i opoziv sesija). Račun koji
je između liste i transakcije dobio `SUPER_ADMIN`, ušao u direktorij, deaktiviran ili anonimiziran i
dalje je bio označen i njegove sesije opozvane.

**Korekcija.** Jedan uslov (`bulkResetEligibleUserWhere`) sada postoji kao Prisma fragment: čitanje ga
koristi u `findMany` (nema filtriranja u memoriji), transakcija zaključava red (`SELECT … FOR UPDATE`),
pa **ponavlja** uslov `findFirst`-om prije ijednog upisa; upisi nose skalarni dio istog uslova, pa
`UPDATE` sam odbija red koji se u međuvremenu promijenio. Račun koji je preskočen ulazi u novi brojač
**`skippedUsers`** (preskok nije `PARTIAL` — ništa ne čeka ponovni prolaz), a allowlista audit akcije je
verzionisana na v2.

**Acceptance.** Konkurentna role/identity promjena ima determinističan ishod i nikad ne zahvata
zaštićenog SuperAdmina: unit test dokazuje preskok bez ijednog upisa i redoslijed **lock → re-read →
upis** kroz `invocationCallOrder`. Dokazi: `bulk-password-reset.service.spec` (**16**, jedan novi),
`bulk-password-reset.controller.spec` (**3**), `security` **14 suite / 112 testa**,
`audit-log|privacy|authentication` **89 suite / 598**. Detalji:
[389](../implementation/389-w250-bulk-reset-eligibility-lock.md).

## 20. Implementacijski closeout — W2.51 (operacija preživi proces koji ju je pokrenuo)

**Zašto.** Bulk reset je bio jedan poziv sa petljom u memoriji: jedini trag o ishodu bili su HTTP
brojači i `Logger.warn`. Pad procesa, timeout proxyja ili izgubljen odgovor ostavljali su stanje u
kojem se ne zna **koji** račun nije blokiran, nema operation ID-ja, nema retryja (`PARTIAL` je bio
terminalan) i nema načina da se stanje pročita.

**Korekcija.** Dvije aditivne tabele (`BulkPasswordResetRun`, `BulkPasswordResetTarget`, migracija
`20271202170000_w251_bulk_reset_manifest`) su manifest koji se commit-uje **prije prvog bloka**:
run `RUNNING` + po jedan target red sa `subjectHash = sha256("bulk-reset:<runId>:<userId>")`. Claim je
uslovni `updateMany` koji postavlja `RUNNING`, `attempts + 1` i lease od 2 minute — dva workera ne mogu
uzeti isti target, a mrtav worker ostavlja red koji se poslije lease-a preuzima. Pad bloka = `FAILED` +
kod (`BLOCK_FAILED`) + backoff **15 s → 60 s → 5 min**, treći neuspjeh = `DEAD_LETTER`
(`BLOCK_EXHAUSTED`). Akcelerator (Redis) ima svoj brojač i flag i nikad ne blokira run. `finalize`
**izvodi** brojače iz target redova (nastavljen run daje iste brojeve), a terminalni prelaz piše audit
**jednom** (`dedupeKey = bulk-password-reset:<operationId>`). `BulkPasswordResetResumeDispatcher`
(60 s, `unref`, re-entrancy guard) nastavlja `RUNNING` runove starije od 30 s. Operater čita
`GET /security/bulk-password-reset` i `GET /security/bulk-password-reset/:operationId` — hash, status,
`attempts` i kod greške, **nikad** `userId`, adresu ili tekst poruke; neispravan id je `404` bez DB
poziva.

**Acceptance.** Restart usred operacije nastavlja rad i operator vidi terminalni status bez PII
curenja: unit test pravi tačno ono stanje koje ostavlja mrtav proces (jedan `BLOCKED` sa
`acceleratorPending`, jedan `RUNNING` sa isteklim lease-om, run `RUNNING`) i dokazuje da `resumePending`
dovodi operaciju do `COMPLETE` uz **jedan** audit zapis, dok svjež run ostaje netaknut; serijalizovani
`operation()` payload ne sadrži nijedan `userId`. Dokazi: `bulk-password-reset.service.spec` (**19**,
4 nova), `bulk-password-reset.controller.spec` (**7**, 4 nova),
`bulk-password-reset.resume-dispatcher.spec` (**5**), `security` **15 suite / 124 testa**; `nest build`,
ESLint, `wiring:check` (**99/637**), route coverage **142/350** bez promjene baseline-a,
`db:migration-policy:check` (**131**). Detalji:
[390](../implementation/390-w251-bulk-reset-durable-manifest.md).

## 21. Implementacijski closeout — W2.52 (identifikatori journala imaju ugovor)

**Zašto.** Prvi korak je bio izmjeriti, ne ponoviti audit: **dužine su već bile ograničene** (DTO je
koristio zajedničke konstante audit modula), pa je taj dio nalaza bio zastario. Ono što je stvarno
nedostajalo bio je **ugovor**: `action` je bio obrazac (`^auth\.[A-Za-z0-9._-]+$`) i propuštao je
`auth.not_a_real_action` kao legitiman filter, `userId` je bio „opaque id" do 128 znakova (e-mail,
session id ili tekst u `entityId OR actorUserId`), nije bilo granice za zahtjev kao cjelinu, cursor
nije bio potpisan ni vezan za filter — i, najkonkretnije, ruta je odbijeni cursor vraćala kao **`500`**,
jer `AuditLogError` nije `HttpException` a controller ga nije mapirao. Acceptance („oversized/malformed
→ `400` prije repository poziva") nije bio ispunjen ni za jedan od tri slučaja.

**Korekcija.** `security-journal-query.ts` drži ugovor na jednom mjestu: `action` mora biti **član
registrovanog kataloga** od 18 `auth.*` akcija (`@IsIn`, `@MaxLength` = najduža registrovana akcija),
`userId` mora biti **cuid** (`@Matches(cuidParamPattern)`, isti ugovor kao W2.45 za `:userId` rute), a
`SecurityJournalQueryGuard` mjeri **cijeli URL** i odbija ga iznad budžeta koji je **zbir granica
polja** (query 349, path+query 369) — prije `ValidationPipe`-a, poslije session/role guarda, sa
`400 AUDIT_INVALID_QUERY`. Cursor je sada potpisan envelope v2 `{ v, id, f, s }`:
`f = sha256(action\0userId)` (16 hex) vezuje token za filter, `s = HMAC-SHA256(secret, "v2|id|f")` se
poredi u konstantnom vremenu, a ključ je postojeći `private.auth.jwtSigningSecret` preko
`JwtSigningSecretLoader`-a — bez novog secreta. Verifikacija ide **prije** `repository.listAuthPage`, pa
lažan/tuđi token ne košta upit; bez ključa paginacija se odbija sa `503 AUDIT_CURSOR_UNAVAILABLE` (prva
stranica radi). Controller mapira `AuditLogError`, pa je odbijeni cursor konačno `400
AUDIT_INVALID_CURSOR`, a neočekivana greška se ne maskira u audit kod.

**Acceptance.** Oversized i malformed vrijednosti daju `400` prije repository poziva: guard odbija
prevelik URL prije parsiranja, DTO odbija nepoznatu akciju i nekorisnički `userId` prije servisa, a
servis odbija lažni/tuđi cursor prije `listAuthPage` — sva tri slučaja su dokazana testom koji tvrdi i
**odsustvo** repository poziva. Dokazi: `security-journal-cursor.spec` (**8**),
`security-journal-query.spec` (**7**), `security-audit-log.controller.spec` (**24**, sa 16),
`security` + `audit-log` **36 suite / 220 testa**; `nest build`, ESLint, `wiring:check` (**99/637**),
route coverage **142/350** bez promjene baseline-a, bez nove migracije. Detalji:
[391](../implementation/391-w252-journal-query-bounds.md).

## 22. Implementacijski closeout — W2.53 (kritične grane imaju izvršeni dokaz)

**Zašto.** Nalaz je nabrajao sedam grana bez testa i tvrdio da su suiteovi „compile-blocked". Mjerenje
je pokazalo dvije stvari: infrastruktura je već bila tu (`integrationSpecs` + izolovana baza po suiteu,
CI job `backend-integration` sa PostgreSQL 17 i Redis 7), a **dvije od sedam grana** su već imale
izvršeni dokaz — durable audit (W2.24, četiri slučaja: outage zadržava događaj, recovery piše tačno
jedan zapis, intent u transakciji pozivaoca, dead-letter kao degraded) i registry recovery (W2.22–23,
šest slučajeva: opoziv sa replike A vidljiv na replici B pored stale Redis replike, legacy token
opozvan i bez ijednog Redis upisa). Preostalih pet — no-MFA gate, purpose/role epoch, marker
verify-consume race, bulk TOCTOU i process restart — imalo je samo dvostruke, a `step-up-policy`
integracija je imala tacno jedan slučaj (non-local actor).

**Korekcija.** Tri suitea, sva tri u `integrationSpecs`: `security-rate-limits.integration.spec.ts`
(no-factor `401` **prije** batch-a: nula `AppSetting` redova, nula audit zapisa, `verify` nije zvan; sa
TOTP-om batch se čita iz baze i postoji tačno jedan `auth.rate_limits_changed` zapis),
`step-up-marker-race.integration.spec.ts` (pravi Redis + pravi PostgreSQL: dva paralelna potrošača —
tačno jedan `true`; purpose namespace; `authzVersion` bump, brisanje credentiala i tuđi subjekt
padaju fail-closed, a marker je i tada potrošen) i dva nova slučaja u
`bulk-password-reset.integration.spec.ts` (TOCTOU sa grant transakcijom koja drži `FOR KEY SHARE` na
redu računa — blok čeka `FOR UPDATE`, ponavlja uslov, target je `SKIPPED` i račun netaknut; restart iz
manifesta mrtvog workera — `resumePending()` dovodi run u `COMPLETE` sa **jednim** audit zapisom i
drugi tick vraća `0`). Jedina produkcijska promjena je `export` funkcije `stepUpMarkerKey`, da test
koristi isti ključ koji consumer čita umjesto da prepisuje string.

**Acceptance.** Grane deterministički prolaze sa stvarnim adapterima: sedam real-DB slučajeva prolazi
lokalno na stvarnom PostgreSQL-u 19 sa svih 131 migracija (rate-limits **2/2**, bulk **5/5**,
uključujući konkurentski TOCTOU i restart), marker suite **5/5** sa in-memory store-om, a Redis grana
(`MULTI/GET/DEL` atomarnost) se izvršava u `backend-integration` jobu na `redis:7-alpine` — jedina
grana u paketu koja nije izvršena prije PR-a, jer sandbox nema `redis-server`. Gate-ovi:
`test:integration-harness` **24/24** (oba suitea registrovana), `security` **16 suite / 139 testa**.
Detalji: [392](../implementation/392-w253-critical-branch-evidence.md).

## 23. Implementacijski closeout — W2.65 (step-up ima svoj budžet)

**Defekt.** `/security/identity/passkey/start` je prepisivao challenge sesije pri svakom pozivu, a nijedna od dvije rute
nije imala vlastito ograničenje — samo session autentikaciju. Posljedica: ceremonija u toku se gasi drugim pozivom, a
DB/RP rad je bio neograničen.

**Ispravka.** `step-up-ceremony-budget.ts`: budžet po sesiji i purposeu (`start` 6/60 s, `verify` 4/60 s) preko slotova u
`PasskeyChallengeStore` (`SET NX EX`), trošen prije ijednog rada; prekoračenje je `STEP_UP_RATE_LIMITED` → 429.
Metrika `step-up-throttled` i pločica u admin kartici; frontend 429 → `errors.rateLimited`.

**Dokaz.** `step-up-ceremony-budget.spec.ts` 7, `identity-passkey.service.spec.ts` 14, `security-identity.controller.spec.ts`
6, `jest security|authentication` 528, frontend 15.

**Granica.** Budžet je po sesiji (ne po računu) da burst ne ugasi druge sesije; login-time passkey ostaje na
`LoginAttemptLimiter`; nema `Retry-After` headera.

## 24. Implementacijski closeout — W2.66 (kvar je koreliran i brojiv)

**Defekt.** Bulk reset kvarovi i degradirani rate-limit audit izlazili su kao proza bez identifikatora, klase i
backloga — nisu se mogli naći u manifestu, povezati s promjenom ni pretvoriti u alert.

**Ispravka.** `security-observability.ts` daje parseable događaje sa zatvorenim skupom klasa i ne-PII identifikatorima
durable redova; bulk reset bilježi `block-failed`/`block-exhausted`/`accelerator-*`/`cache-invalidation-failed` uz
`backlog` (samo na failure putu) i metriku `bulk-reset-failures`, a rate-limit audit `privileged-audit.degraded` uz
akciju, aktera i `durable` flag.

**Dokaz.** `security-observability.spec.ts` 5, `bulk-password-reset.service.spec.ts` 20, `security-rate-limits.service.spec.ts`
11, `jest security` zeleno, frontend kartica 10 + `i18n:check`.

**Granica.** Alert prag ostaje ops konfiguracija (kao CAPTCHA/HIBP pragovi); `runId` je korelacijski ključ jer kvarovi u
dispečeru nemaju HTTP request ID.
