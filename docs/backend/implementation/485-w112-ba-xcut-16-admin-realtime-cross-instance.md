# W1.12 — `BA-xcut-16`: admin realtime prelazi granicu replike

**Datum:** 2026-12-14
**Val:** 1 (production safety perimeter), Faza 4
**Nalaz:** `BA-xcut-16` (P2) — „Admin realtime je process-local i gubi cross-replica događaje"

## 1. Šta je nalaz tvrdio i šta je stvarno bilo

Audit: „in-process admin realtime hub ne prelazi granice replike; admin promjena na replici A nije emitovana websocket klijentima na replici B."

Tačno, i to u punom smislu:

```ts
export class AdminConfigRealtimeHub {
  private readonly listeners = new Set<Listener>();   // jedan proces
```

`AdminConfigChangeInterceptor` je nakon uspješne mutacije zvao `hub.publish(...)`, hub je prošao kroz svoje listener-e, gateway je emitovao u `role:admins` sobu — **na toj instanci**. Socket.IO Redis adapter (Faza 3.1) je već postojao i prenosio je *sobe* između replika, ali `hub.publish` nikad nije ni stigao do adaptera: bio je `Set` u memoriji procesa, pa je emitovao samo lokalno.

Posljedica koju je admin vidio: promijeni routing pravilo na instanci A, ekran kolege spojenog na instancu B **ne pokaže ništa** — ne kasno, nego nikad, do ručnog reload-a. Isto za `sla`, `catalog`, `groups`, `templates` — svih pet domena iz `adminConfigDomains`.

`GroupScopeRealtimeHub` je imao isti oblik, ali je za njega cross-replica put već bio riješen (`scoped-group-config-dispatcher` koristi `serverSideEmit` kroz adapter). Ostao je `AdminConfigRealtimeHub`.

## 2. Implementacija

Novi modul `backend/src/common/admin-realtime/admin-config-realtime.bridge.ts`, po ugovoru koji u ovom sistemu već nose `W3.25` (settings) i `W3.69` (config-versioning):

- **Redis Pub/Sub je brz put, ne istina.** Commitovani red u PostgreSQL-u ostaje autoritativan; ispad brokera znači „B sazna pri sljedećem učitavanju", nikad „promjena je izgubljena";
- kanal `servicedesk:admin-config:updated`, poruka `{ version: 1, originId, entries }`;
- **`originId` filter**: publisher ne rebroadcastuje sopstvenu poruku. Bez toga bi socketi na instanci A dobili `admin.config.updated` **dvaput** (jednom lokalno iz interceptora, jednom iz sopstvene Redis poruke) — dva refresh-a na svakom admin ekranu;
- **nepoznat domain ili akcija se odbija**, ne nagađa: vokabular (`adminConfigDomains`, `create|update|delete`) je zatvoren, a poruka koju starija instanca ne razumije ne smije proizvesti emitovanje koje nije tačno;
- **publish je fail-open** (`status !== 'ready'` → preskoči; `Promise.race` sa 500 ms deadlineom; svaka greška → `false`). Admin mutacija je već commitovana kad se ovo zove — Redis koji je pao ne smije oboriti zahtjev.

`admin-config-change.interceptor.ts`: poslije lokalnog `hub.publish` (nepromijenjeno) zove `publishAdminConfigRealtime(...)` kao fire-and-forget. Redis klijent je `@Optional()` i **posljednji** u konstruktoru, pa svaka postojeća konstrukcija (unit testovi, stariji module grafovi) radi bez izmjene — samo bez cross-instance dijela.

`admin-config-realtime.subscriber.ts` — `AdminConfigRealtimeSubscriberService` (po uzoru na `SettingsRealtimeSubscriberService`): svaka API instanca sluša kanal kroz `subscribeRedisChannel` (koji već nosi error listener, reconnect i retry svakih 30 s) i prosljeđuje primljene payload-e svom lokalnom hub-u.

### Šta poruka NE nosi

`AdminConfigUpdatedPayload` je i prije ovog paketa bio dokumentovan kao „who, what domain, which HTTP action, when" — nema vrijednosti konfiguracije. Most prenosi **isti** payload koji bi instanca emitovala da je zahtjev pao na nju, pa ne može procuriti ništa što lokalni emit već ne izgovara. Test to pinuje (`most ne nosi sadrzaj konfiguracije`).

### Granica koja se ne dira

`role:admins` soba ostaje **globalna** (samo neskopovani ADMIN/SUPER_ADMIN), kako `adminRealtimeRoomName` dokumentuje. Ovaj paket ne dodaje scoped feed i ne mijenja membership.

## 3. Dokaz

**Unit (`admin-config-realtime.bridge.spec.ts`, 10 testova):** round-trip kroz encode/parse, `originId` filter, više domena u jednoj poruci, odbijanje nepoznatog domaina/akcije/verzije/nevazećih tipova, `actor = null` kao validna sistemska promjena, publish preskače kad klijent nije `ready`, publish je fail-open na grešku brokera, publish ide na **admin-config** kanal (ne settings), publish bez klijenta je tih.

**Cross-instance (`admin-config-realtime.cross-instance.integration.spec.ts`, 3 testa, realan Redis):** dvije Socket.IO instance sa **pravim** Redis adapterom i pravim pub/sub kanalom.

1. admin promjena na instanci A stiže do socketa spojenog na **instancu B** (izmjereno **278 ms**);
2. promjena se **ne** emituje dvaput na instanci koja ju je napravila (tačno jedan `admin.config.updated`);
3. poruka ne nosi sadržaj konfiguracije — samo `action`, `actorName`, `actorUserId`, `domain`, `occurredAt`.

Spec je registrovan u `run-isolated-integration.mjs` (W1.10 guard to i zahtijeva: spec koji postoji a nije na listi se nikad ne izvršava).

**Napomena iz pisanja testa:** obje „instance" u integracionom testu žive u jednom procesu, pa dijele modul-level `adminConfigRealtimeInstanceId` — i B bi A-ovu poruku preskočio kao „svoju". U produkciji svaki proces ima svoj id; u testu je origin naveden eksplicitno (`buildAdminConfigRealtimeMessage([payload], 'instance-a')`), pa test izvršava put o kojem govori. Prva verzija testa je pala upravo na tome i to je bio stvarni nalaz o testu, ne o kodu.

## 4. Granica

- **Redoslijed i tačnost isporuke** nisu zagarantovani (Pub/Sub je at-most-once). Za admin realtime je to prihvatljivo: poruka je „nešto se promijenilo u domenu X", a istina je u PostgreSQL-u.
- **Instanca koja se upravo diže** neće dobiti poruke objavljene prije pretplate; admin ekran ionako učitava stanje pri otvaranju.
- **`GroupScopeRealtimeHub`** nije mijenjan — njegov cross-replica put (`serverSideEmit` kroz adapter) je zaseban i pokriven svojim testovima.
- **Worker** ne montira WS gateway, pa mu pretplata ne služi ničemu; servis je u globalnom modulu iz istog razloga kao settings pretplatnik — graf modula, ne ručna lista, odlučuje ko sluša.
