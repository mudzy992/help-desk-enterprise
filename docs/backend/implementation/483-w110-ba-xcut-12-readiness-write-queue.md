# W1.10 — `BA-xcut-12`: readiness dokazuje schema kompatibilnost, write capability i queue flow

**Datum:** 2026-10-29
**Val:** 1 (production safety perimeter), Faza 4
**Nalaz:** `BA-xcut-12` (P2) — „Readiness ne dokazuje schema kompatibilnost, write capability ni queue flow"

## 1. Šta je nalaz tvrdio i šta je stvarno bilo

Audit (2026-10-24) je naveo tri stvari. Dvije su bile tačne, jedna je **zastarjela već u trenutku pisanja paketa**:

| Tvrdnja | Stanje prije `W1.10` |
|---|---|
| „ne dokazuje schema kompatibilnost" | **više nije tačno** — `W1.2` je u `/health/ready` ugradio `schemaCompatibilityQuery()` (`expectedSchemaMigration` u `_prisma_migrations`, bez nedovršene migracije) |
| „ne dokazuje write capability" | **tačno** — probe je bio `SELECT 1` iza kojeg stoji read-only replika, role bez `INSERT`, ili `default_transaction_read_only` |
| „ne dokazuje queue flow" | **tačno** — `PING` prolazi i na Redisu koji odbija upis (ACL bez `+set`, read-only replica, `maxmemory` + `noeviction`), a to je jedini put kojim ide svaki scheduled job |

Zato ovaj paket **ne prepisuje** ono što je već dokazano; on dodaje dvije provjere koje su falile i **izvlači schema provjeru u vlastiti check**, da se „PostgreSQL radi a šema je pogrešna" vidi iz odgovora, a ne iz loga.

## 2. Implementacija

`backend/src/modules/health/health-probes.ts` — ugovor:

```
fatalno (503):     database, schema, redis, auditAnchor, websocketAdapter
degradirano (200): databaseWrite, queue
```

- `resolveReadinessStatus` je **čista funkcija** i jedino mjesto koje odlučuje HTTP status:
  fatalni pad → `fail` (503, izvan rotacije); samo degradirani pad → `degraded` (200, u rotaciji, imenovan u `degradedReasons`); sve prošlo → `ok`;
- `degradedReasons` je **zatvoren vokabular** (`database_write`, `queue_write`) — nikad poruka, host ili vrijednost;
- zavisnost se **ne provjerava ako je prethodnik pao** (write probe se ne izvršava kad `SELECT 1` ne prođe): monitor ne troši budžet na odgovor koji već zna.

`database-write-probe.ts` — write dokaz:

- INSERT u stvarnu tabelu (`AppSetting`, `key` je unique), čitanje nazad i poređenje, pa **rollback**;
- rollback je namjeran: readiness ne smije ostaviti red za sobom, a `ROLLBACK` poslije uspješnog upisa **i dalje dokazuje** da je `INSERT` bio dozvoljen;
- runtime role ima DML a ne DDL (`W1.2`), pa probe ne smije tražiti DDL da bi dokazao upis — i ne traži;
- tip je strukturni (`ReadinessWriteClient`), pa ga zadovoljavaju `PrismaService`, generisani `PrismaClient` u integracionom testu i fake u unit testu.

`queue-write-probe.ts` — queue dokaz:

- `queue.add()` probe joba → `getJob(id)` mora ga naći → `remove(id)`;
- `add` bez `id`-a je pad; izgubljen job između `add` i `get` je pad (proxy/namespace koji odbaci upis);
- `remove` je best-effort: pokvaren cleanup ne pretvara zdrav red u pad, ali read-back greška se ne guta;
- job je inertan (`attempts: 1`, `removeOnComplete/Fail`, bez procesora), pa ga worker nikad ne izvršava.

`health.controller.ts` — queue se injektuje `@Optional()`: worker ne montira `HealthModule`, a deployment koji ga montira bez reda dobija `ok` za tu provjeru (isti ugovor kao za svaku neinjektovanu zavisnost). Status: 503 **samo** za `fail`.

## 3. Zašto `degraded` nije 503

Instalacija je projektovana fail-open na Redis (`ops/runbook/redis-down.md`: „API odgovara, keševi promašuju"). Ako bi pad queue-a vratio 503, Coolify bi izbacio **sve** instance iz rotacije zbog kvara koji ne sprječava servisiranje tiketa — kvar reda bi se pretvorio u potpuni prekid. Suprotna greška, prijavljivanje `ok` (staro ponašanje), skriva kvar u kojem nijedan scheduled job ne ide. `degraded` je treće stanje i jedino tačno: **u rotaciji, ali imenovano**.

Docker healthcheck (`docker-compose.yml`) i dalje gleda `r.ok` — `degraded` je 200, pa kontejner ostaje healthy, što je i namjera.

## 4. Dokaz

```
health-probes.spec.ts           12/12
health-write-probes.spec.ts      9/9
deployed-revision.spec.ts        2/2
app.module.spec.ts               2/2   (DI sa @Optional queue)
tsc --noEmit                     0 grešaka u izmijenjenim fajlovima
ESLint (src/modules/health)      čist
```

Testovi pokrivaju baš nalaz:

- `SELECT 1` prođe a write padne → `database: ok`, `databaseWrite: fail`, **`status: degraded`**, razlog `database_write`, i **poruka greške se ne pojavljuje u odgovoru**;
- `PING` prođe a upis u red padne → `redis: ok`, `queue: fail`, **`degraded`**, razlog `queue_write`, bez `NOPERM` u tijelu;
- schema mismatch → `schema: fail`, **`fail`** (503), i write probe se **ne izvršava**;
- `PING` padne → queue probe se ne izvršava, `checkSchema` se ne poziva;
- fatalno pobjeđuje degradirano i **briše** degradirane razloge (izvan rotacije write putevi nisu priča);
- write probe: insert → read-back → rollback, **bez reda u tabeli**; read-back bez reda je pad; `INSERT` bez dozvole je pad; ponovljeni run ne pada zbog kolizije (`AppSetting.key` je unique);
- queue probe: `add`→`find`→`remove`, `add` bez `id`-a je pad, izgubljen job je pad **i cleanup se ipak izvršava**, pad `remove`-a ne ruši zdrav red.

Real-PostgreSQL suite (`database-write-probe.integration.spec.ts`, `PRIVACY_IT_DATABASE_URL`): probe prolazi, **ne ostavlja `__health_write_probe__` red**, ponovljiv je, a transakcija postavljena na `READ ONLY` **pada** — to je read-only replika iz nalaza.

## 6. Nusnalaz: sedam real-DB suiteova nikad nije izvršeno

Prvi pokušaj ovog paketa je napisao `database-write-probe.integration.spec.ts`, pustio ga kroz CI — i **PG+Redis je bio zelen** iako se taj spec **nije izvršio**. Razlog: `scripts/run-isolated-integration.mjs` izvršava **samo** ono što je na `integrationSpecs` listi; `jest.config.cjs` ima `testRegex: .*\.spec\.ts$`, ali izolovani job ne pokreće cijeli `src/`, nego tu listu. Postojeći guard (`W2.22`) pokrivao je **samo** `src/modules/users` i `src/modules/security`.

Guard je proširen na **cijelo `src/`** i odmah je našao **sedam** specova koji su napisani, commitovani i **nikad izvršeni**:

```
src/modules/authentication/passkey-clone-revocation.integration.spec.ts
src/modules/change-log/change-log-actor.integration.spec.ts
src/modules/change-log/change-log-append-only.integration.spec.ts
src/modules/change-log/change-log-correlation.integration.spec.ts
src/modules/settings/settings-dependent-reset-history.integration.spec.ts
src/modules/settings/settings-request-correlation.integration.spec.ts
src/modules/sla/sla-admin-read-scope.integration.spec.ts
```

Svi su **registrovani** u ovom paketu (lista je izvor istine za izvršavanje), a guard sada pada u **oba** pravca: spec koji postoji a nije na listi (`dormant`) i unos koji pokazuje na nepostojeći fajl (`dangling`). To je ista klasa greške kao nalaz: **zeleno bez dokaza**.


**Isti guard je odmah uhvatio grešku u ovom paketu.** Prvi realni run `database-write-probe` speca pao je na `22P02: invalid input value for enum "SettingScope": "GLOBAL"` — `SettingScope` ima samo `PUBLIC | PRIVATE`, a unit test je to propustio jer je provjeravao samo da SQL sadrži `INSERT INTO "AppSetting"`. Popravka: `PUBLIC`, plus tvrdnja u unit testu da SQL sadrži vrijednost koju kolona **prihvata**. Bez realne baze probe bi tvrdio „baza ne može pisati" na bazi koja može — što je tačno suprotan nalaz od onog koji treba dokazati.

Njihova sadržina i da li svaki od njih zaista prolazi na realnoj bazi je posao paketa koji ih je napisao — ovdje je ispravljena **izvršivost**, ne njihove tvrdnje. Prvi realni run će pokazati stanje; ako neki padne, to je stvarni nalaz za taj modul, ne za ovaj paket.

### 6.1 Drugi ustanovljeni slučaj: `credentialFingerprint` je stizao kao `[REDACTED]`

Prvi realni run `passkey-clone-revocation.integration.spec.ts` (jedan od sedam registrovanih) pao je na:

```
Expected: "547890360921d55a"
Received: "[REDACTED]"
```

Nije greška u specu — **spec je bio u pravu cijelo vrijeme**. `PasskeyCredentialService` je pisao audit polje `credentialFingerprint`, a dijeljeni rječnik tajni (W3.20) matchuje `credential`, pa je redakcija zamijenila vrijednost **prije upisa**. Incident `auth.mfa_passkey_clone_detected` je tako gubio jedini podatak koji postoji da kaže **koji je uređaj uklonjen**.

Popravka je **preimenovanje**, ne izuzetak: `passkeyFingerprint`. Izuzimanje riječi `credential` oslabilo bi redakciju za svaki budući `credential*` ključ, a vrijednost je prvih 16 hex znakova `sha256(credentialId)` — hash, nikad sam kredencijal. Usklađeno: producer, audit schema allowlist, unit + integracioni spec, i18n labele (bs/en), frontend `knownAuditMetadataFields`, članci 355 i audit 01.

Novi regresijski test u `audit-event-policy.spec.ts` čuva **obje** strane: `passkeyFingerprint` prolazi, a staro ime bude **odbijeno** — allowlist ga odbija već prije redakcije (`AUDIT_METADATA_FIELD_NOT_ALLOWED`), pa ga producent ne može vratiti.

Ovo je drugi put da je isti guard našao stvarni kvar: prvo u **ovom** paketu (`SettingScope`), sada u **tuđem** modulu, koji je godinama bio „zelen" jer se nikad nije izvršio.

### 6.2 Treći i četvrti nalaz: `change-log-actor` (dvije odvojene greške)

**a) Zastarjela verzija heša.** Spec je tvrdio `hashVersion === 2` (verzija koju je W3.73 isporučio). Zapisivač je od tada prešao na v3 (W3.78, correlation id-jevi) i v4 (W3.81, code-point diff digest) — pa je svaki red koji proizvede izgledao kao neusklađen sa brojem koji je spec hardkodirao. Popravka: tvrdnja je „v2 ili novije", jer ono što ovaj suite dokazuje (**actor je pokriven lancem**) važi od v2 nadalje; pinovanje trenutne konstante zapisivača samo bi pomjerilo datum isteka.

**b) Brisanje korisnika van maintenance sesije.** `prisma.user.delete()` na realnoj bazi pada:

```
42501 CHANGELOG_APPEND_ONLY:UPDATE is not allowed on ChangeLog
```

`ChangeLog.actorUserId` je `onDelete: SetNull`, pa brisanje korisnika tjera PostgreSQL da izvrši **UPDATE nad append-only tabelom**, a trigger ga odbija. **To nije bug u proizvodu**: `delete-user.ts` nikad ne briše sa root klijenta — zove `preserveChangeLogActorSubject` i delete **u istoj transakciji**, pa je maintenance sesija još na snazi kada se FK aktivira. Spec je zvao bazu direktno i time testirao put kojim proizvod ne ide.

Spec sada radi isto što i proizvod, istim redom, u istoj transakciji (`deleteUserLikeProduction`). Time je i dalje dokazao ono zbog čega postoji — da atribucija nadživi brisanje — ali kroz stvarni put.

### 6.3 Runner: jedan pad više ne skriva ostale

`runIsolatedIntegration` je prekidao na prvom padu, pa je svaki naredni uspavani spec koštao **novih ~27 minuta CI-ja** i skrivao sve iza sebe. Sada se svaki suite pokuša u vlastitoj bazi, padovi se skupljaju i ispisuju zajedno na kraju, a run i dalje pada ako je bilo koji pao (exit code je ugovor). Test u `run-isolated-integration.test.mjs` pinuje taj kontrakt — uhvati pad, zapiši ga, očisti bazu, prijavi imenom, i dalje padni.

### 6.4 Peti nalaz: dva settings speca brišu `ChangeLog` sirovo

`settings-request-correlation.integration.spec.ts` (i, po istom obrascu, `settings-dependent-reset-history`) čistili su redove sa `prisma.changeLog.deleteMany(...)` sa root klijenta:

```
42501 CHANGELOG_APPEND_ONLY:DELETE is not allowed on ChangeLog
```

Proizvod već ima **jedina propisana vrata** za to — `deleteChangeLogRows`, koji otvara imenovanu maintenance sesiju unutar transakcije i upisuje razlog u `ChangeLogMaintenance`. Oba speca sada idu kroz njega.

Novi statički guard u `run-isolated-integration.test.mjs` provjerava sve integration specove: ako neki sirovo mutira `ChangeLog` (`deleteMany|delete|update|updateMany`) a ne očekuje odbijanje (`CHANGELOG_APPEND_ONLY` / `toThrow` / `rejects`), test pada. Nema troška i pada na review-u, a ne poslije 27 minuta baze. **28/28**.

### 6.5 Šesti nalaz: `select` bez kolona koje hash pokriva

`change-log-append-only.integration.spec.ts` je nakon uključivanja padalo sa `{ ok: false, checked: 0 }` — `HASH_MISMATCH` na prvom redu. Uzrok nije u lancu: **projekcija**. `select` je nabrajao kolone iz v1/v2 ere, a od v2 hash pokriva actor snapshot (`actorType`, `actorSubject`, `actorLabel`), a od v3 correlation id-jeve (`requestId`, `causationId`, `idempotencyKey`). Verifikator je dobijao red sa `null` na tim mjestima i re-hashirao ga — pa je „prekid" postojao samo u upitu.

Popravka: `select` uključuje **sve što envelope hashira**. To je i opšte pravilo koje ovaj paket ostavlja za sobom: projekcija za verifikator nije stvar ukusa.

### 6.6 Stanje nakon ispravki

Run `49268481877`: **152/153 prošlo, 1 pao** (`change-log-append-only`, gore opisano i popravljeno). Svih sedam ranije uspavanih specova se sada stvarno izvršava. Popravke su bile isključivo u **testovima i runneru** — nijedan produkcijski put nije mijenjan, osim preimenovanja `credentialFingerprint` → `passkeyFingerprint` (§6.1), koje je ispravljalo stvarni gubitak podatka u auditu.

## 5. Granica

- `queue` provjera postoji u **API** procesu; worker nema `HealthModule` i to je namjerno (worker ima vlastiti `/health/worker` heartbeat ugovor).
- `degraded` **ne utiče** na Coolify/Docker rotaciju; operativni signal za degradirano stanje je u tijelu odgovora i u admin „System health" kartici, ne u HTTP statusu. Ko želi tvrdu kapiju može je dobiti na monitoru koji čita `status`, ali instalacija je namjerno fail-open.
- Write probe koristi `AppSetting` jer je mala, indeksirana tabela koju aplikacija sama piše; nije „testna" tabela i ne zahtijeva migraciju.
- Outbox/DLQ dubina, worker backlog i `ops-health` signali ostaju izvan ovog nalaza (`BA-xcut-15`/`W1.11` za Redis reconnect/offline queue).

## 7. Post-review korekcija — obavezno queue DI povezivanje

Provjera posljednjeg CI runa i implementacije potvrdila je da je `HealthController` queue zavisnost bila `@Optional()`: ako bi API slučajno montirao `HealthModule` bez registrovanog reda, readiness bi pogrešno prijavio queue kao `ok`. To je protivno namjeni probe-a. Sada `HealthModule` direktno uvozi `IntegrationQueueCoreModule`, a kontroler zahtijeva `@InjectQueue(integrationQueueName)` bez fallbacka. API i dalje ne pokreće queue workera; dobiva samo queue client potreban za `add`/read-back/remove probe. Nedostajuće DI povezivanje sada sprečava boot/test compile umjesto da readiness sakrije grešku.

`AppModule` test eksplicitno razrješava `HealthController` nakon compile-a cijelog modula, uz zamjenski integration queue. Ciljani health probe testovi ostaju 21/21; app-module testovi 2/2. Ciljani ESLint izmijenjenih health fajlova prolazi bez upozorenja. Nije pokrenuta produkcijska migracija niti DB operacija. Nova izmjena čeka CI za svoj commit.

## 8. CI gate i backend upozorenja — 2026-12-19

Backend CI `npm run lint` sada poziva `npm run security:unused-code`, koji izvršava `eslint . --max-warnings=0`. Time neiskorištene deklaracije i argumenti više ne ostaju samo kao GitHub annotations/warnings: svaki warning obara CI. Na osnovu annotations runa `50535152681` uklonjena su preostala dva unused warninga (`TicketHistoryEntry` i argument `where`), a puni backend lint sada prolazi sa nula warninga. Ovo nije zamjena za TypeScript/testove; to je deterministički CI alarm za ESLint prijave.

Na grani su lokalno prošli: health + AppModule testovi **23/23**, wiring guard **14/14**, full backend ESLint sa `--max-warnings=0`. PostgreSQL/Redis integration dokaz za ovu promjenu čeka novi CI run; produkcijska baza nije dirana.
