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

## 5. Nezavisna post-review provjera (W1.12 closeout)

Pregledani su ugovor iz ovog članka, PR #203, kontroler-dekoratori, interceptor, lokalni hub, Redis most/pretplatnik, Socket.IO broadcast i testna registracija.

| Zahtjev | Nalaz pregleda |
|---|---|
| Izmjena na A osvježava admin socket-e na B | Put je potpun: dekorator → interceptor → lokalni hub → Redis Pub/Sub → pretplatnik → B-ov hub → globalni `role:admins` broadcast. Cross-instance integracioni test koristi dva Socket.IO servera, stvarni Redis Pub/Sub i adapter. |
| Lokalni događaj se ne duplira | Lokalni emit ostaje na origin instanci; njen Redis povratni događaj se odbacuje po `originId`. Integracioni test provjerava tačno jedan emit. |
| Redis ne postaje izvor istine ni uslov za admin mutaciju | Mutacija i lokalni emit ne zavise od uspjeha cross-instance publish-a; `ready` provjera i rok od 500 ms su fail-open. Gubitak Pub/Sub poruke je eksplicitno ograničen na osvježavanje pri sljedećem učitavanju, ne na gubitak trajnih podataka. |
| Payload ne prenosi konfiguracijske vrijednosti | Parser rekonstruiše allowlist polja (`domain`, `action`, actor i vrijeme); dodatna polja iz Redis poruke se ne prosljeđuju. Test zaključava oblik payload-a. |
| Samo predviđeni admini dobijaju događaj | Broadcast koristi postojeću globalnu `role:admins` sobu; W1.12 ne mijenja članstvo ni dodjelu soba. |
| Svih pet domena radi preko istog zatvorenog ugovora | Pregledani su route dekoratori za `routing`, `sla`, `catalog`, `groups` i `templates`. Dodatno, parserova allowlista je vezana direktno za `adminConfigDomains`, a test potvrđuje da prihvata svaki član javnog ugovora — uklanja mogućnost tihog drifta između tipa i wire parsera. |
| Redis inicijalna greška/reconnect | Pretplatnik koristi zajednički `subscribeRedisChannel` sa error listenerom, hvatanjem početne subscribe greške, ponovnim pokušajem i urednim zatvaranjem; reconnect ugovor je centralizovan u tom helperu. |

**Zaključak:** pregled nije našao funkcionalno odstupanje od traženog nalaza niti razlog za promjenu arhitekture. Pub/Sub ostaje at-most-once i nije garancija isporuke tokom prekida brokera; ta granica je namjerna i dokumentovana. Pronađen je manji rizik održavanja: ručno duplirana lista domena mogla bi zastarjeti. Post-review izmjena je uklanja i dodaje test koji zaključava usklađenost s javnim ugovorom.

**Nezavisni dokazi:** PR #203 je prošao CI gate, Backend build + test i Backend PostgreSQL + Redis integration u runu [49306941743](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49306941743), uključujući stvarni Redis cross-instance test. U ovom post-review prolazu, ciljani bridge i interceptor unit testovi prolaze **17/17**, a ESLint nad bridge, subscriber, interceptor, modul i test fajlovima prolazi. Pokušaj dodatnog `app.module.spec.ts` u istoj Jest invokaciji završio je OOM nakon što su dva ciljana suite-a već prošla; zato se taj lokalni pokušaj ne navodi kao prolazan dokaz. Lokalni Redis servis nije dostupan za novo izvođenje integracionog testa; njegov dokaz je CI run naveden iznad.

**Status:** W1.12 (`BA-xcut-16`) je implementiran i nezavisno pregledan. Post-review closeout je evidentiran u [PR #219](https://github.com/mudzy992/help-desk-enterprise/pull/219). Nema produkcijske DB operacije ni migracije.
