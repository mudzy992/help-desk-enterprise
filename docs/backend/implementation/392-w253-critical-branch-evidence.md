# W2.53 — `BA-security-09`: kritične grane imaju izvršeni dokaz, ne komentar

**Datum:** 2026-12-29 · **Nalaz:** `BA-security-09` (P2, `security` + `authentication` + `audit-log`) · **Status:** zatvoreno · **Veličina:** L

## 1. Nalaz — i šta je od njega stvarno ostalo

Audit je tvrdio dvije stvari: da **sedam** najrizičnijih grana nema test — no-MFA rate-limit branch,
purpose/role epoch, marker verify-consume race, bulk TOCTOU, process restart, durable audit i registry
recovery — i da je „lokalno svih 6 suiteova compile-blocked". Prvi korak je bio izmjeriti, ne
ponoviti:

- **infrastruktura je već postojala.** `backend/scripts/run-isolated-integration.mjs` drži registar
  realnih suiteova i pokreće svaki u **svojoj** bazi (`it_<pid>_<index>_<slug>`, `--runInBand`), a CI
  job `backend-integration` ih izvršava na `postgres:17-alpine` + `redis:7-alpine`, sa
  `db:privileges:verify` i `db:restore:test` prije njih. „Compile-blocked" je bio simptom okruženja
  bez `PRIVACY_IT_DATABASE_URL`, ne koda;
- **dvije od sedam grana su već imale izvršeni dokaz.** Durable audit je pokriven od W2.24
  (`privileged-audit.integration.spec.ts`: audit outage zadržava događaj, recovery piše tačno jedan
  zapis, intent živi u transakciji pozivaoca, dead-letter se čita kao degraded), a registry recovery
  od W2.22/W2.23 (`session-revocation.integration.spec.ts`: opoziv commitovan na replici A vidljiv je
  na replici B **pored** stale Redis replike, legacy token ostaje opozvan i kad Redis upis nikad nije
  ni napravljen, tuđi `sid` nije prihvaćen, cutoff se ne primjenjuje na živu `sid` sesiju);
- **preostalih pet nije imalo nijedan izvršeni dokaz**, samo unit dvostruke: no-MFA gate je bio
  `isEnabled: false` u mock-u, marker race je bio `jest.fn()`, epoch je bio literal u testu, bulk
  TOCTOU je bio `invocationCallOrder` nad stub-om, a process restart je bio fixture u memoriji;
- i **jedna stvarna rupa u pokrivenosti**: `step-up-policy.integration.spec.ts` je imao **tacno
  jedan** slučaj (non-local emergency actor), pa je najrizičniji branch — SuperAdmin **bez ijednog**
  faktora koji mijenja (slabi) login limite — bio dokazan samo mock-om.

Acceptance iz audita („navedene grane deterministički prolaze u CI-u sa stvarnim storage adapterima")
zato nije bio ispunjen za pet od sedam grana.

## 2. Korekcija

### 2.1 `security-rate-limits.integration.spec.ts` — no-MFA gate nad pravim settings tabelama

Prvi slučaj: SuperAdmin bez markera i sa `isEnabled() === false`. Policy mora odbiti **prije** ijednog
upisa — zato test ne gleda samo izuzetak (`401 IDENTITY_CONFIRMATION_REQUIRED`, `method: totp`), nego
i **odsustvo** stanja: `verify` nije pozvan, `AppSetting` redova za četiri `private.security.rateLimits.*`
ključa nema, `auth.rate_limits_changed` audit zapisa nema, a `current()` i dalje vraća default. Drugi
slučaj: isti akter sa TOTP-om prolazi, pa se batch **čita iz baze** (`SecurityRateLimitConfigLoader`
vraća 77/120/4/9), a `auth.rate_limits_changed` zapis postoji **tačno jedan** i nosi nove vrijednosti.
Time je acceptance nalaza (`401/403 i nula settings/audit writeova za no-factor callera`) dokazan na
stvarnim adapterima, a ne na dvojniku.

### 2.2 `step-up-marker-race.integration.spec.ts` — marker sa pravim Redis-om i pravim PostgreSQL-om

Pet slučajeva, svaki jedna grana:

1. **verify-consume race.** Dva paralelna `consumeFreshConfirmation` za isti marker — tačno jedan
   vraća `true`, a treći poziv `false` (nema kopije koju bi race ostavio). Store potrošnju radi sa
   `MULTI/GET/DEL`, pa ovo dokazuje atomarnost, ne redoslijed poziva.
2. **purpose epoch.** Marker mintovan za `identity-confirmation` ne zadovoljava `bulk-password-reset`;
   njegov vlastiti purpose i dalje prolazi — dakle namespace je stvarno razdvojen.
3. **role epoch.** `User.authzVersion` bump (svaka promjena role) → `false`, i marker je **ipso facto
   potrošen** (`peek` je `null`): neuspješna provjera ne ostavlja marker za ponovni pokušaj.
4. **credential epoch.** Red passkeya obrisan → `false`, marker potrošen.
5. **subject.** Marker mintovan za drugi subjekt ne zadovoljava pozivaoca.

Da bi suite mogao da mint-uje marker bez WebAuthn ceremonije, a da pritom ne prepisuje string iz
produkcijskog koda, `stepUpMarkerKey` je **eksportovan** iz `identity-passkey.service.ts` — test sada
koristi isti ključ koji consumer čita.

### 2.3 `bulk-password-reset.integration.spec.ts` — TOCTOU i restart pod pravim lock-om

Dva nova slučaja uz postojeća tri:

- **TOCTOU, stvarno konkurentski.** Druga konekcija upiše `UserRole` grant i **drži** transakciju
  otvorenom (FK provjera je već uzela `FOR KEY SHARE` na redu računa); `execute()` tada listu vidi
  kao eligibilnu i **čeka** na `FOR UPDATE`; test čeka da PostgreSQL prijavi lock (`pg_locks` sa
  `granted = false`, bounded), pa pusti grant. Blok se odblokira, **ponovi** uslov, vidi `SUPER_ADMIN`
  i ne upiše ništa: račun ostaje bez flaga, bez cutoff-a i sa živim sesijama, a target je `SKIPPED`
  (`flagged: false`, `sessions: 0`), dok `skippedUsers` raste. Preskok se ne prijavljuje kao
  `PARTIAL` ni kao „changed".
- **process restart.** Manifest se piše **direktno** u stanju koje je mrtav worker ostavio: run
  `RUNNING` sa heartbeat-om starijim od 30 s i target `RUNNING` (attempt 1) sa isteklim lease-om.
  `resumePending()` (nova instanca servisa = novi proces) dovrši operaciju: target `BLOCKED`,
  `attempts` 2, run `COMPLETE`, tačno **jedan** audit zapis za cijelu operaciju — i drugi tick nema
  šta da radi (`0`).

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `security-rate-limits.integration.spec.ts` (novi) | **2** — bez faktora: `401 IDENTITY_CONFIRMATION_REQUIRED`/`method: totp`, `verify` nije pozvan, **0** `AppSetting` reda, **0** audit zapisa, `current()` = default; sa TOTP-om: batch commitovan i pročitan (77/120/4/9), **tačno 1** `auth.rate_limits_changed` zapis |
| `step-up-marker-race.integration.spec.ts` (novi) | **5** — race (tačno jedan `true` + treći `false`), purpose epoch, role epoch (+ marker potrošen), brisanje credentiala (+ marker potrošen), tuđi subjekt |
| `bulk-password-reset.integration.spec.ts` | **5** (sa 3) — novi: TOCTOU pod `FOR UPDATE` (target `SKIPPED`, račun netaknut, `skippedUsers ≥ 1`) i restart (`COMPLETE`, `attempts` 2, jedan audit zapis, drugi tick `0`) |
| Lokalno izvršeno (stvarni PostgreSQL 19, svih **131** migracija) | **7/7** real-DB slučajeva prolazi: rate-limits **2/2**, bulk **5/5** (uključujući konkurentski TOCTOU i restart) |
| Marker suite lokalno | **5/5** prolazi sa in-memory store-om (dokaz da su epoch/namespace slučajevi ispravni); **Redis grana se izvršava samo u CI-ju** — lokalno nema `redis-server` |
| `scripts/run-isolated-integration.mjs` | oba nova suitea **registrovana** u `integrationSpecs`; `test:integration-harness` **24/24** |
| `src/modules/security` | **16 suite / 139 testa** prolazi (4 integracione suite preskočene bez `PRIVACY_IT_DATABASE_URL`) |
| Već pokriveno, bez duplikata | durable audit: `privileged-audit.integration.spec.ts` (**4**, W2.24); registry recovery: `session-revocation.integration.spec.ts` (**6**) |

## 4. Granica

- **Nema šeme, nema migracije, nema produkcijske logike osim jednog `export`-a.** `stepUpMarkerKey` je
  iz funkcije postao eksportovana funkcija istog tijela; ponašanje se ne mijenja.
- **Sedam grana, dva vlasnika dokaza.** Durable audit i registry recovery ostaju gdje su bili
  (W2.24 / W2.22–23) — ovaj paket ih **navodi** kao dokaz i ne prepisuje ih; duplikat bi bio drugi
  test istog ugovora, ne jači dokaz.
- **Redis grana je CI-only.** Sandbox nema `redis-server`, pa je lokalno dokazana logika (epoch,
  namespace, subjekt) i atomarnost potrošnje preko in-memory store-a; `MULTI/GET/DEL` atomarnost i
  `keyPrefix` ponašanje tvrdi `backend-integration` job na `redis:7-alpine`. Ovo je jedina grana u
  paketu koja nije izvršena prije PR-a.
- **Bounded čekanje na lock.** TOCTOU slučaj ne spava fiksno: čeka `pg_locks` najviše 15 s i **pada**
  ako lock nikad ne nastane — tiha verzija bi prolazila i kad mehanizam ne radi.
- `BA-security-10` (step-up start/verify abuse limit) i `BA-security-11` (failure observability)
  ostaju otvoreni — P3, `W2.54`+.
