# W1.11 — `BA-xcut-15`: Redis reconnect, ograničeno čekanje i circuit breaker

**Datum:** 2026-12-14
**Val:** 1 (production safety perimeter), Faza 4
**Nalaz:** `BA-xcut-15` (P2) — „Redis reconnect/offline queue/circuit-breaker i namespace contract nisu potpuni"

## 1. Šta je nalaz tvrdio i šta je stvarno bilo

Audit je naveo tri stvari pod jednim nalazom. **Namespace dio je već bio zatvoren** (`W1.3`/`W1.4`: `DEPLOYMENT_ENV` prefix, production validacija, TLS/CA ugovor, dokazano na Redis 7 TLS) — `01-production-safety-perimeter.md` to i kaže: „`BA-xcut-15` ostaje otvoren samo za reconnect/offline-queue/circuit-breaker dio".

Ono što je stvarno falilo nije bilo *nedostajuće podešavanje* nego **nedostajuća izmjena**:

| Tvrdnja | Stanje prije `W1.11` |
|---|---|
| „reconnect/backoff nije eksplicitan ugovor" | tačno — klijent je bio `new Redis({ host, port, ... })` bez ikakve politike; ponašanje je bilo ono što ioredis podrazumijeva |
| „offline queue nije eksplicitan ugovor" | tačno, i **gore od praznine**: `enableOfflineQueue` je default `true`, pa se komanda izdata dok Redis ne radi **stavlja u red i čeka**, umjesto da se odbije |
| „circuit-breaker" | nije postojao nigdje — svaki zahtjev je za vrijeme ispada ponovo plaćao punu cijenu |

### Izmjereno, ne procijenjeno

Nalaz je o ponašanju koje niko nije mjerio, pa je prvi korak bilo mjerenje. Na klijentu kakav proizvod **danas** pravi (`lazyConnect: true`, svi ostali ioredis defaulti) protiv porta na kojem ništa ne sluša:

```
GET  →  odbijeno nakon 10 538 ms   (MaxRetriesPerRequestError)
```

**Deset i po sekundi po komandi.** Svaka fail-open grana u proizvodu je `try`/`catch` oko Redis poziva — login limiter koji po dizajnu nikad ne zaključava nikoga zbog ispada, authz keš čiji je fallback PostgreSQL, publish invalidacije. Sa defaultima te grane nisu bile mrtve, ali su se izvršavale **poslije deset sekundi**, što je suprotno od onoga što `ops/runbook/redis-down.md` obećava operateru („API odgovara, keševi promašuju").

## 2. Odluka koja je mogla biti pogrešna

Prva verzija ovog paketa je postavila `enableOfflineQueue: false` — „odbij odmah". Mjerenje je pokazalo da je to **regresija**:

```
enableOfflineQueue: false + lazyConnect: true
GET na ZDRAVOM Redis-u → odbijeno nakon 2 ms, status: connecting
```

Prva komanda zdravog procesa bila bi odbijena, jer klijent u stanju `wait` još nije „upisiv". Sa `lazyConnect` (koji je namjeran — API i worker se moraju podići i kad Redis ne radi) to znači da **svaki** proces izgubi prvu komandu. Odbila bi se i komanda izdata tokom kratkog reconnecta od 200 ms.

Zato je politika drugačija: **red ostaje uključen, a čekanje je ograničeno.**

```
maxRetriesPerRequest: 1      →  10 538 ms  →  256 ms   (izmjereno)
commandTimeout: 1500         →  zaledje za vezu koja je otvorena ali ne odgovara
retryStrategy: 250 ms × 2^n, cap 5 000 ms
```

`maxRetriesPerRequest: 1` nosi glavninu (256 ms izmjereno); `commandTimeout` pokriva slučaj koji red ne vidi — zaglavljenu TCP vezu gdje je socket „upisiv" a odgovora nema.

## 3. Implementacija

`backend/src/common/redis/redis-client-contract.ts` — jedan modul, tri stvari:

- **`redisReconnectDelayMs(times)`** — čista funkcija: `250 ms`, pa duplo, sa gornjom granicom od `5 s`. Granica je bitna: bez nje kašnjenje raste u beskraj i instanca koja je preživjela ispad čeka minutama prije nego primijeti da se Redis vratio. Nikad ne vraća `null` — ioredis tada **prestaje** da se reconnectuje, a recovery put iz runbooka je „Redis se vrati i instanca to sama primijeti", ne „redeploy";
- **`redisClientPolicyOptions({ forRealtimeAdapter })`** — politika za dijeljeni klijent; adapter dobija **istu** reconnect strategiju ali **bez** per-command ceilinga (njegovi publish/subscribe klijenti su dugovječni i njihove komande nisu request-scoped: `PUBLISH` koji sleti 200 ms kasnije tokom reconnecta je isporučen događaj, ne spor page load);
- **`RedisCircuitBreaker`** — stanje jednog procesa: `closed` → kvar → `open` na 5 s → **jedan** probni pokušaj → uspjeh ga zatvara.

`create-redis-client.ts` prima `{ forRealtimeAdapter }` i uvlači politiku; `ws-redis-adapter.ts` traži variants bez ceilinga; `create-bullmq-root-configuration.ts` zadržava `maxRetriesPerRequest: null` (worker usred posla mora **sačekati** Redis, a ne izgubiti posao) uz eksplicitnu reconnect strategiju.

### Prekidac je spojen, ne mrtav kod

`PrincipalContextLoader` je najtopliji Redis poziv u proizvodu — jednom po autentificiranom zahtjevu. Njegov `cacheClient()` sada pita prekidac prije nego dotakne Redis:

- otvoren prekidac → `tracePrincipalContextCache('redis_circuit_open')`, `null` → **fallback na PostgreSQL**, isto kao i prije;
- `read_error` otvara prekidac, svaki drugi odgovor (uključujući `no_pointer`, `no_payload`) ga **zatvara** — bez toga bi keš koji se vratio ostao preskočen do restarta procesa;
- `no_client` je neutralan: to znači da je prekidac sam preskočio poziv, ne da je Redis odgovorio.

Prekidac je **instanca na loaderu**, ne modul-level singleton. Prva verzija je bila globalna i `principal-context.loader.spec.ts` je to uhvatio: jedan test koji simulira ispad ostavio je prekidac otvorenim za sljedeći test. U procesu je `PrincipalContextLoader` Nest singleton, pa je instanca i dalje „jedan odgovor za cijelu instancu" — što je i tačan obim, jer svi pozivaoci u instanci razgovaraju sa istim Redisom preko iste mreže.

### Zamka koju je mjerenje uhvatilo u sopstvenom rješenju

`duplicate()` **kopira opcije**. `subscribe-redis-channel.ts` duplicira dijeljeni klijent da dobije subscribera — pa bi naslijedio i `commandTimeout`. Za subscriber je to pogrešno: drži vezu otvorenu i njegove komande nisu request-scoped; `SUBSCRIBE` koji traje duže od ceilinga bio bi odbijen i most se **nikad ne bi digao**. Zato: `duplicate({ commandTimeout: undefined })`.

## 4. Dokaz

**Unit (`redis-client-contract.spec.ts`, 18 testova):** raspored reconnecta (prvi, dupliranje, granica, nikad `null`, neispravan ulaz), politika dijeljenog klijenta (ceiling, `maxRetriesPerRequest`, **odsustvo** `enableOfflineQueue` — zamka je zabilježena testom da je neko ne „popravi" nazad), BullMQ politika (`null` ostaje), adapter varijanta (bez ceilinga), prekidac (zatvoren → kvar → otvoren → prozor → **tačno jedan** probni pokušaj → uspjeh zatvara), `withRedisBreaker` (rezultat, kvar, preskakanje bez poziva, i fail-open granica: otvoren prekidac znači „predji na fallback", nikad „odbij zahtjev").

**Loader (`principal-context.loader.spec.ts`, 28 testova):** novi test dokazuje da nakon prvog Redis kvara sljedeći zahtjevi **ne diraju Redis uopšte** (`redisCalls` ostaje 1) a odgovor je i dalje ispravan iz baze.

**Real-Redis (`scripts/redis-reconnect-contract.mjs`, CI korak u PG+Redis jobu):** mjeri zdrav Redis (uključujući prvu komandu i kontrolnu grupu za `enableOfflineQueue`), mrtav port (ranije izmjereno **254 ms**), schedule i breaker. Skripta uvozi politiku iz `dist/`, pa provjerava da su opcije na klijentu, ne samo u modulu. Post-review provjera je kasnije našla da prva verzija **nije stvarno testirala oporavak postojeće ioredis veze** nakon privremenog prekida; sekcija nije dokazivala da konekcija radi bez restarta.

**Guard (`scripts/redis-reconnect-contract.test.mjs`, 4 testa, unit job):** provjerava da je contract korak **vezan u CI** (ista klasa greške kao `W1.10`: dokaz koji postoji a nikad se ne izvršava), da skripta stvarno mjeri (ioredis, mrtav port, `Date.now()`), da uvoz ide iz builda i da CI build stoji **prije** nje, te da unit ugovor pokriva sve tri tvrdnje nalaza.

## 5. Granica

- **Mrežni prekid koji Redis ne vidi** (partition bez FIN/RST): `commandTimeout` ograničava komandu, ali TCP veza se ne zatvara sama — ioredis reconnect radi tek kad socket javi grešku. Postojeći watchdog (`OpsWatchdogService`) ima svoj klijent i deadline, pa ga ovo ne mijenja.
- **Prekidac je po procesu.** Nije dijeljen preko Redisa — prekidac koji bi pitao Redis da li je Redis dostupan nema smisla upravo kad je odgovor „ne". Cijena je jedan odbijen poziv po `openMs` po instanci.
- **Prekidac je spojen samo na authz keš.** Ostale fail-open grane (login limiter, unread count, summary keš, publish invalidacije) dobile su ograničeno čekanje preko politike klijenta, ali ne i sopstveni prekidac — svaka već ima svoj `try`/`catch` sa fallbackom, a dodavanje prekidaca na svaku je posao koji vrijedi raditi samo ako mjerenje pokaže da je čekanje i dalje problem. Politika klijenta mu je skinula 10,5 s na ~250 ms.
- **`enableOfflineQueue` ostaje `true`** i to je odluka, ne propust — dokumentovano u §2 i zaključano testom.

## 6. Šta ovaj paket nije dirao

Namespace dio (`BA-xcut-03`, `BA-xcut-09`, `BA-xcut-30`, `W1.3`/`W1.4`) ostaje kako je zatvoren. TLS/CA ugovor, ACL kanali, `DEPLOYMENT_ENV` prefix i `redis:tls-contract` dokaz se ne mijenjaju — politika iz ovog paketa ide **iznad** njih.


## 7. Nezavisna post-review provjera — stvarni reconnect nakon prekida veze

Ponovni pregled koda skripte našao je nesklad između tvrdnje i dokaza: prethodni test provjeravao je samo čistu funkciju `redisReconnectDelayMs()` i breaker model. Nije prekidao TCP put i posmatrao da li isti ioredis klijent zaista uspostavi novu vezu. Zato raniji opis reconnecta kao potvrđenog ponašanja bio je preširok; ovdje ga ispravljamo.

`redis-reconnect-contract.mjs` sada pravi lokalni TCP relay ispred stvarnog Redis servisa. Nakon uspješnog upisa, relay prekine postojeću vezu i privremeno odbacuje novu; zatim ponovo propušta TCP saobraćaj do istog Redis-a. Test zahtijeva da **isti ioredis klijent** ponovo emituje `ready`, izvrši `PING` i to uradi bez `disconnect()`/redeploy ciklusa. Provjera ima rok od 12 sekundi i čisti svoj privremeni ključ. Guard test zahtijeva i nedostupan/dostupan relay scenario, pa se buduća regresija ne može sakriti zadržavanjem samo testa konstanti.

Lokalno: W1.11 ciljani Jest **53/53**, script guard **4/4**, strict ESLint prolazi i `node --check` prolazi. Ovaj sandbox nema lokalni Redis servis (`redis-server` nije instaliran), pa se realni relay test nije lokalno izvršavao; naredni CI PostgreSQL + Redis job je obavezna izvršna potvrda nove skripte. Master CI `50542170547` je prošao, ali njegov PostgreSQL + Redis job bio je **skipped** po change-scopeu, zato se on ne navodi kao reconnect dokaz. Nema produkcijske baze ni migracije.
