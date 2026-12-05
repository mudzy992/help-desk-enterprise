# W3.69 — `BA-config-versioning-17`: invalidation poslije primjene, dokazana kroz outbox

**Datum:** 2026-12-21
**Nalaz:** [`BA-config-versioning-17`](../audits/30-config-versioning.md#13-registar-nalaza) (cache invalidation tokom apply transakcije nema dokaz cross-instance post-commit koherencije, P2)
**Veze:** [`W3.25`](422-w325-ba-settings-02-cluster-atomic-configuration.md) (jedna revizija postavki, `servicedesk:settings:updated`), [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (jedna aktivacija, jedna transakcija), [`W3.68`](435-w368-ba-config-versioning-16-retention-matrix.md) (prethodni paket), uzor `W2.43` (`GroupMembershipInvalidationDispatcher`)

## 1. Defekt: primjena je obavijestila samo sebe

`activate` i `rollback` su radili sve ispravno **unutar** transakcije: zaključavanje aktivacije, usporedi-i-postavi na `ACTIVE`, zapis verzije, change-log, audit. Zatim su u `finally` bloku zvali `invalidateConfigurationCachesAfter(...)` — i to je bilo sve. Nijedan drugi proces nije saznao da se konfiguracija promijenila:

1. **`AppSetting` listing** (TTL **5 s**) je keširan po instanci. Druga instanca je do **5 sekundi** odgovarala starim vrijednostima — i duže, jer nema mehanizma koji ju je tjerao da ponovo učita.
2. **Routing, SLA, katalog, šeme obrazaca, šabloni** ne žive u `AppSetting` tabeli nego u svojim. Za njih nije bilo ni TTL-a ni obavijesti: instanca koja je držala OU katalog i katalog grupa aktera nastavljala je da radi po starom raspoređivanju **dok se ne restartuje**.
3. **Nije bilo trajne namjere.** Da je proces pao između commita i (nepostojeće) objave, nitko ne bi mogao reći da je obavijest dugovana — nema reda, nema retryja, nema dead-lettera.
4. **`CacheInvalidationService` je već postojao**, ali ga je koristio samo `groups` (`W2.43`). `readThrough` putanja („provjeri reviziju prije keša") nije bila u upotrebi ni u jednoj produkcijskoj putanji, pa se rješenje nije smjelo na nju oslanjati.

Nalaz je tražio **dokaz post-commit koherencije**, ne „poziv na invalidaciju".

## 2. Rješenje

### 2.1 Namjera je red u outbox-u, upisan u istoj transakciji

`scheduleConfigurationInvalidation(transaction, { cacheInvalidation?, revision, domains })` (`configuration-invalidation.ts`) upisuje `configuration.apply` / `applied` kroz `CacheInvalidationService.schedule` **na proslijeđenoj transakciji**. Dedupe ključ je `revision:sha256('applied')`, `maxAttempts = 20`.

- Commit primjene ⇒ red postoji. Rollback primjene ⇒ red ne postoji.
- Pad procesa između commita i dostave ⇒ red je i dalje `PENDING`, sljedeći tick ga preuzima.
- Nedostaje vlasnik dostave (CLI, skripte, specovi) ⇒ `{ scheduled: false }`, primjena prolazi; keševi ističu na TTL.

### 2.2 Jedna revizija po primjeni

`persistActivatedConfigVersion` sada:

- **bumpuje** `ConfigRevision` ako primjena **nije** pisala `settings` (routing/SLA/katalog/šabloni ne diraju `AppSetting`, pa bi bez toga brojač i dalje imenovao prethodnu konfiguraciju); ako je pisala `settings`, `applySettingsSnapshot` (`W3.25`) je već pomjerio brojač — drugi bump bi najavio generaciju `N+2` za jednu vidljivu izmjenu;
- čita reviziju **u istoj transakciji**, konvertuje je kroz `settingsRevisionNumber` (`BigInt` → `number`, clamp na `INTEGER` granicu jer outbox `assertRevision` prima 1..2 147 483 647);
- zakazuje invalidation i vraća `configurationRevision` u rezultatu, koji ulazi u audit metadata (`configVersionActivated`/`configVersionRolledBack` allowlista, **aditivno** — verzija šeme ostaje nepromijenjena).

`applyConfigSnapshot` ostaje čista funkcija transakcije; servis za invalidaciju se **ne** ubacuje u nju. Hook živi tamo gdje revizija i nastaje.

### 2.3 Dostava: `ConfigurationInvalidationDispatcher`

Uzor je `GroupMembershipInvalidationDispatcher` (`W2.43`): `setInterval` **3 s**, `maxDispatchPerTick = 25`, `drain()` se ne preklapa, greška ⇒ `throw` ⇒ outbox retry/backoff ⇒ dead-letter.

Razlika je namjerna: **revizija se čita iz baze u trenutku dostave**, ne iz reda. Retry poslije kasnije aktivacije tada najavljuje generaciju koju baza stvarno drži, a log linija `configuration_invalidation_delivered revision=N` daje operatoru broj koji može uporediti sa audit zapisom.

Redoslijed u jednom deliveryju:

1. pročitaj `ConfigRevision` iz baze;
2. `invalidateConfigurationCaches()` — **prije** objave, jer ova instanca upravo servira listing iz svojih keševa;
3. objavi na `servicedesk:configuration:invalidated` (`{ version, originId, revision }`, bez sadržaja konfiguracije i bez domena — primalac radi isto za svaku domenu: „isprazni šta si keširao");
4. neuspješna objava ⇒ `CONFIGURATION_INVALIDATION_PUBLISH_FAILED` iz handlera ⇒ `CacheInvalidationService` to prevodi u `retry` (pa u `dead-letter` kad se potroši budžet od 20 pokušaja) — vidljivi dug, a ne lažno „dostavljeno".

Bez brokera (`redis` nije injektovan — instalacija bez Redisa) dostava je lokalna i uspješna: multi-instance deployment bez Redisa ne postoji, pa nema kome objaviti.

### 2.4 Prijem: `configuration-invalidation.bridge.ts`

`startConfigurationInvalidationSubscriber` koristi zajednički `subscribeRedisChannel` (isti helper kao `settings` realtime i `W3.25`), pa naslijeđuje fail-open ponašanje: nema `error` listenera bez handlera, `duplicate()`/`subscribe()` padne ⇒ nema bridgea, retry svakih 30 s, aplikacija ostaje gore.

Poruka se **odbija** ako nije `version: 1`, nema `originId` ili revizija nije cijeli broj ≥ 1 (`configuration_invalidation_message_invalid`). Vlastita poruka se ignoriše (`originId === configurationInvalidationInstanceId`) — instanca je keševe ispraznila već pri commit-u. Tuđa poruka isprazni listing, OU katalog i katalog grupa aktera; izuzetak u evikciji se loguje i **ne** prekida pretplatu.

Kanal je **brza staza, ne istina**: ako poruka izostane (broker, reconnect, instanca pokrenuta poslije objave), red u outbox-u je taj koji garantuje dostavu, a TTL (5 s) je posljednja linija odbrane.

### 2.5 Wiring

- `ConfigVersioningModule` importuje `CacheInvalidationModule` i registruje `ConfigurationInvalidationDispatcher` kao **obavezan** provider (modul bez njega bi commitao aktivacije čiju obavijest nitko ne dostavlja) i eksportuje ga.
- `ConfigVersioningService` dobija **opcioni** `Pick<CacheInvalidationService, 'schedule'>` (specovi i skripte grade servis bez Nest kontejnera), pa ga prosljeđuje u `activate` i u `executeConfigRollback`.

Nema nove migracije: `OutboxMessage` i `ConfigRevision` već postoje (`W3.25`, `W2.43`).

## 3. Površina

- **Audit metadata** `config_version.activate` / `config_version.rolled_back`: novo polje `configurationRevision` (brojač, `operational`) — **aditivno**, šema ostaje v3/v2.
- **API:** nepromijenjen (`configurationRevision` je u auditu, ne u odgovoru; klijent ne mora znati za reviziju da bi radio).
- **Nove klase:** `configuration-invalidation.ts` (ugovor), `configuration-invalidation.bridge.ts` (kanal), `configuration-invalidation.dispatcher.ts` (dostava).
- **Zapažanja operatora:** `configuration_invalidation_delivered revision=N`, `configuration_invalidation_message_invalid`, `configuration_invalidation_apply_failed type=…`, `configuration_invalidation_drain_failed reason=…`.

## 4. Dokaz

- **`configuration-invalidation.spec.ts` (4):** namespace/ključ/revizija, transakcija se prosljeđuje ne mijenja, `{ scheduled: false }` bez vlasnika, greška se **propagira** (obavijest koja se ne može upisati ruši primjenu, ne skriva dug).
- **`configuration-invalidation.bridge.spec.ts` (18):** prihvatanje/odbijanje poruka (nije JSON, pogrešna verzija, bez `originId`, razlomljena/nula/string revizija, `null`), objava na kanalu, preskakanje bez brokera i u `reconnecting`, neuspješna objava ⇒ `false` bez izuzetka, objava koja visi ⇒ `false` poslije 5 ms, pretplata na jedan kanal, evikcija za tuđu poruku, ignorisanje vlastite, brojanje odbijenih, pretplata preživljava izuzetak u evikciji.
- **`configuration-invalidation.dispatcher.spec.ts` (7):** samo `configuration.apply`, revizija iz baze (43, ne 7 iz reda), redoslijed „evikcija pa objava", neuspjeh brokera ⇒ `retry` uz lokalno ispražnjene keševe, lokalna dostava bez brokera, prazan outbox, dva `drain()` se ne preklapaju.
- **`persist-activated-config-version.spec.ts` (18, +5):** invalidation se zakazuje u transakciji primjene sa revizijom iz transakcije, poruka ne nosi sadržaj konfiguracije, `settings` domena **ne** bumpuje dvaput, routing bumpuje, primjena prolazi bez vlasnika; postojeće asercije pojačane (`configurationRevision` u audit metapodacima = 8).
- **`configuration-invalidation.integration.spec.ts` (4, stvarna baza):** rollback primjene ne ostavlja red i vraća reviziju, commit ostavlja `PENDING` red koji **druga** instanca preuzme (`succeeded`, pa `idle`), neuspješna objava vraća red u `PENDING` (`retry`), poziv bez vlasnika ne piše red. Registrovan u `backend/scripts/run-isolated-integration.mjs`.
- **Lokalno:** `config-versioning` + `settings` **88 suite / 525 testova** zeleno (9 skipped), `audit-action-schema-registry` 7/7, `app.module.spec` 2/2, `install-di-metadata` 3/3; `npx tsc --noEmit` bez novih grešaka, `npx nest build` exit 0, `wiring:check` 99 controllera / 640 ruta.

## 5. Ograničenja (zapisana, ne prećutana)

1. Kanal je best-effort. Ako Redis padne u trenutku dostave, red ide u retry — koherencija kasni, ali se **dogodi**; TTL (5 s) pokriva samo `AppSetting` listing, ne OU/grupa kataloge, pa je retry jedini put za njih.
2. `AppSetting` listing ima TTL 5 s, ali OU katalog i katalog grupa aktera **nemaju** TTL — bez dostave oni se ne osvježavaju. To je razlog zašto je outbox, a ne samo pub/sub, nosilac garancije.
3. Revizija je clampovana na `INTEGER` granicu za outbox; `ConfigRevision` ostaje `BigInt` i taj clamp vrijedi samo u payloadu (dostava ionako čita bazu).
4. Admin realtime hub (`AdminConfigRealtimeHub`) je in-process; druge instance ne dobijaju WebSocket push, ali dobijaju ispravne podatke na sljedeći zahtjev.
5. Instalacioni tok (`apply-install-blueprint`) primjenjuje konfiguraciju **prije** nego što instance postoje, pa namjerno ne zakazuje obavijest.
6. E2E acceptance nije pokrenut lokalno; gate je CI (unit + integracija + docs guard + `audit:traceability`).
