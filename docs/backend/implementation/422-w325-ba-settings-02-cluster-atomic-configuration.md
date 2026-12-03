# W3.25 — `BA-settings-02`: konfiguracija je jedna revizija u bazi, a sigurnosna politika se ne čita iz keša

**Datum:** 2026-12-05
**Nalaz:** [`BA-settings-02`](../audits/07-settings.md#ba-settings-02--process-local-konfiguracijska-propagacija) (P1, `settings`)
**Veze:** audit 07 §5, §11 red 02; [`W3.24`](421-w324-ba-settings-01-secret-envelope-encryption.md) (isti `AppSetting`), `ops/runbook/redis-down.md`

## 1. Nalaz

Konfiguracija je bila istinita **po procesu**:

- `settings-snapshot.ts` drži `WeakMap` sa listingom cijele tabele i TTL-om od 5 s; upis resetuje samo lokalnu mapu;
- `SettingsRealtimeHub` je `Set` listenera u istom procesu, pa `settings.updated` dobiju samo socketi instance koja je pisala;
- payload se objavljivao poslije commita kroz `optional chaining`, tj. bez ikakvog kanala van procesa.

Scenarij iz audita nije teorijski: instanca A uključi read-only režim ili rotira auth mode, a instanca B do 5 s (ili duže, ako je zahtjev zagrijao TTL) nastavi puštati upis koji je A upravo zabranila — i njeni socketi ne dobiju ni događaj. Efektivna politika je zavisila od toga na koju repliku load balancer pošalje zahtjev.

## 2. Odluka: dvije stvari, ne jedna

Audit traži i **durable reviziju** i **distribuiranu invalidaciju**. Uvedene su obje, sa jasnom podjelom:

| sloj | šta rješava | šta ne rješava |
| --- | --- | --- |
| `ConfigRevision` (jedan red, `BIGINT`, raste u **istoj transakciji** kao upis) | „da li je moj keš iza?", bez skeniranja tabele; preživljava restart; identična na svim instancama | ne obavještava nikoga |
| Redis Pub/Sub `servicedesk:settings:updated` | obavještene instance odbace listing i pošalju `settings.updated` svojim socketima u milisekundama | nije izvor istine; broker može pasti |
| svježe čitanje sigurnosno-kritičnih ključeva u svakom zahtjevu | enforcement ne zavisi ni od keša ni od brokera | košta jedan `findMany` po zahtjevu, i to samo kad se traži neki od tih ključeva |

Ključna posljedica: **„stari policy allow" je nemoguć** nezavisno od stanja brokera. Publikovanje je best-effort (500 ms timeout, nikad ne obara snimanje), pretplata se retry-ja kroz postojeći `subscribeRedisChannel` (30 s), a revizija je ono što operator može provjeriti trajno.

## 3. Revizija

```prisma
model ConfigRevision {
  id        String   @id
  revision  BigInt
  updatedAt DateTime @updatedAt
}
```

Migracija `20271205100000_w325_config_revision` je aditivna: nova tabela, početna vrijednost `1`, ništa se ne prepisuje.

- `bumpSettingsRevision(tx)` se poziva **unutar** transakcije koja piše postavke (`persistSettingValues`, `upsertInstallSetting`, `applySettingsSnapshot`). Upis van transakcije bi najavio promjenu koja se može rollback-ovati.
- Jedan batch od pet ključeva = **jedna** revizija (`PersistSettingValuesResult.revision`), pa je „šta se promijenilo" i dalje jedan događaj.
- `BigInt` namjerno: brojač se nikad ne resetuje; `INTEGER` bi ponovio zamku `BA-security-audit-webhook-11`. U payload/log ide `Number` (2^53 je daleko).

## 4. Sigurnosno-kritični ključevi

Lista je na jednom mjestu (`settings-critical-keys.ts`) i namjerno mala — ključ ulazi tamo kad **zastarjela vrijednost mijenja odluku**, ne kad je vrijednost „važna":

`private.readOnlyMode.{enabled,modulesCsv,activeModulesCsv,bypassRolesCsv}`, `private.auth.mode`, `private.security.captcha.{provider,secretKey}`.

`private.install.completedAt` je **izostavljen** (W3.26): čita ga globalni setup guard na **svakom** zahtjevu, a to je jednosmjerni latch — zastarjela vrijednost može biti samo „još nije završeno", što pada na sigurnu stranu (503 dok druga instanca ne dovrši). Svježina tu ne otvara ništa, a koštala je cijelu aplikaciju jedan upit po zahtjevu; vidi [`423`](423-w326-ba-settings-03-serialized-configuration-writes.md) §6.

`settings-critical-snapshot.ts` ih čita **svježe u zahtjevu**; `rememberCriticalSettingValue` pokriva read-after-write u istom zahtjevu. Van zahtjeva (boot, worker, CLI) nema keša i ostaje pojedinačno čitanje. Tabela se ne može listati → fallback na staro ponašanje, nikad na praznu vrijednost.

> **Ispravka (W3.26, [`423`](423-w326-ba-settings-03-serialized-configuration-writes.md) §8):** prva verzija je kritične ključeve čitala **drugim** `findMany`-jem pored listinga koji zahtjev već plaća. To je bilo tačno, ali je svaki zahtjev koji primjenjuje politiku plaćao dva `AppSetting` upita — smoke je to vidio (3,04 upita po zahtjevu prema budžetu 2,1). Sada kritični read **progura listing zahtjeva da bude svjež** (jedan `findMany`, koji se odmah **objavi** u shared cache uz novi TTL) i odgovara iz njega; svaki drugi read u istom zahtjevu — i u narednim zahtjevima — koristi taj snapshot. Ista svježina, jedan upit manje.

## 5. Realtime preko instanci

- kanal: `servicedesk:settings:updated`
- poruka: `{ version: 1, originId, revision, entries[] }` — `entries` su već filtrirane kroz `shouldBroadcastSetting`, pa primaoci ne odlučuju ponovo šta je za socket.
- `originId` je identitet procesa (`randomUUID` pri bootu); instanca preskače **svoju** poruku jer je lokalno već primijenjena u commitu.
- primalac prvo **odbaci listing** (`invalidateSharedSettingsSnapshot`), pa primijeni događaje na hub — socketi i keš padaju zajedno; inače bi zahtjev koji ide u međuvremenu mogao poslužiti vrijednost koju je događaj upravo najavio kao promijenjenu.
- poruka koja se ne razumije u cjelini se **odbija** (`settings_realtime_message_invalid`, brojač `rejected`), nikad djelimično primjenjuje.
- pretplatnik živi u `SettingsRealtimeSubscriberService` (settings modul), ne u websocket gateway-u: i worker čita postavke i mora odbaciti svoj listing.

Signali: `readSettingsRealtimeMetrics()` → `publishAttempts`, `publishSkipped`, `received`, `rejected`; log linije `settings_realtime_*`.

## 6. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `settings-revision.spec.ts` (2) | monotono raste, početna vrijednost kad reda nema |
| unit | `settings-critical-snapshot.spec.ts` (6) | jedan upit za cijeli kritični set, read-after-write, van zahtjeva bez keša, fallback na grešku, ograničena mapa, lista ključeva |
| unit | `settings-realtime.bridge.spec.ts` (8) | roundtrip, odbijanje nepotpune poruke, publish na zdravom klijentu, fail-open (nema klijenta/reconnecting/timeout/greška), primjena uz invalidaciju, preskakanje sopstvene poruke, brojači, preživljava i nemoguć `duplicate()` |
| unit (cluster) | `settings-cluster.spec.ts` (4) | **dvije instance**: B vidi staru vrijednost dok ne stigne poruka, pa novu; kritični ključ je svjež i **bez** brokera; jedna revizija po batchu; snimanje uspijeva uz pokvaren broker |
| integracija | `settings-revision.integration.spec.ts` (PostgreSQL) | revizija raste tačno jednom po commitu (i u batchu), a kritična vrijednost upisana **drugom konekcijom** je ono što sljedeći zahtjev vrati iako je listing keširan na minut |
| postojeći | `settings-snapshot.spec.ts` | tvrdnja „jedan upit za tri ključa" podignuta na „jedan listing + jedan kritični upit" |

## 7. Migracija i deploy

Migracija `20271205100000_w325_config_revision` je **aditivna** i mora biti primijenjena prije nego novi kod krene u rad: `bumpSettingsRevision` piše u `ConfigRevision` unutar svake transakcije koja mijenja postavke. Ako tabele nema, snimanje postavki pada (a to uključuje install wizard i svaku izmjenu u administratorskom ekranu). `database-runtime-contract` pinuje upravo ovu migraciju, pa readiness prijavljuje 503 dok se ne primijeni.

## 8. Šta ostaje otvoreno

- `BA-settings-03` (write skew zavisnosti, `W3.26`), `-04` (`readOnly` metadata), `-06` (`[REDACTED]` kao stvarna vrijednost), `-07` (request ID u change logu), `-08` (per-key change log za automatske resetove), `-09` (revision/ETag na API-ju — revizija sada postoji u bazi, API ugovor je zaseban nalaz), `-10`, `-11`.
- Realtime kanal prenosi **ključeve**, ne vrijednosti: instanca koja primi događaj učitava vrijednost iz baze, pa nema drugog izvora istine.
- Latencija publikovanja nije mjerena pod opterećenjem; `publishSkipped`/`received` su brojači, ne histogrami.
