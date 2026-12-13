# Backend audit 07 — settings

**Status:** audit završen  
**Datum:** 2026-10-22  
**Modul:** `backend/src/modules/settings`  
**Baseline ocjena:** **6,39/10**  
**Nalazi:** 3 P1, 6 P2, 2 P3, 10 pozitivnih zapažanja  
**Implementacija:** nije započeta; korekcije čekaju završetak kompletnog backend audita

## 1. Executive summary

`settings` je centralni configuration control plane za autentikaciju, session politiku, CAPTCHA/rate limiting, read-only mode, audit, privatnost, SMTP/inbound e-mail, directory sync, integracije, tikete, SLA, izvještaje i gotovo sve add-on funkcije. Modul ima kvalitetan typed registry, startup provjeru metadata, value/type/allowed-value validaciju, atomski batch write, obavezan razlog, dependency graph i redakciju secreta iz registry i change-log responsea. Write ruta traži `settings.write`; obični ADMIN bez tog permissiona ne može mutirati postavke.

Tri P1 nalaza ipak značajno spuštaju baseline. Prvo, `secret` je samo klasifikacija: stvarna vrijednost se čuva kao plaintext JSON u `AppSetting.value`; tu su JWT signing secret, LDAPS bind password, SMTP/Graph/Teams credentials, private key PEM, webhook HMAC i drugi credentiali. Drugo, settings snapshot i realtime hub su process-local. Druga instanca može do pet sekundi koristiti staru security konfiguraciju, a `settings.updated` nije distribuiran; promjena auth moda/signing secreta, read-only moda, CAPTCHA/rate-limit/session pravila zato nije cluster-atomic. Treće, dependency provjera nema revision/serialization ugovor: paralelne transakcije nad parent/dependent ključevima mogu obje validirati stari snapshot i commitovati konačno stanje koje krši registry dependency invariant.

Dodatno, `readOnly` je samo UI metadata i API ga ne enforcea; svaki writer sa `settings.write` može izmijeniti install-owned bookkeeping. Svaki ADMIN — uključujući OU-scoped ADMIN bez `settings.write` — može pročitati kompletan privatni registry i vrijednosti svih non-secret postavki. Redacted placeholder nije rezervisan na write strani i može postati stvarni secret. Change log nema request ID korelaciju, a automatski reset dependent ključeva nema zaseban per-key change-log zapis. DTO/registry nemaju jedinstvene size limite za ključ i string vrijednost.

## 2. Scope i inventar

| Metrika                    |                                                                                                   Vrijednost |
| -------------------------- | -----------------------------------------------------------------------------------------------------------: |
| TypeScript fajlovi         |                                                                                                          131 |
| Produkcijski fajlovi       |                                                                                                          103 |
| Spec fajlovi               |                                                                                                           28 |
| Produkcijske linije        |                                                                                                        9.375 |
| Kontroleri                 |                                                                                                            2 |
| Servisi                    |                                                                                                            1 |
| Definicijske datoteke      |                                                                                                           55 |
| Direktne module zavisnosti | `assets`, `authentication`, `authorization`, `branding`, `change-log`, `install`, `notifications`, `tickets` |

Pregledane povezane površine:

- `AppSetting` Prisma model i persistence classification;
- registry construction, metadata validator i sve definicijske porodice;
- secret, private i public read/write tokovi;
- dependency state, preview i reset planner;
- request/shared snapshot cache i cache invalidation helperi;
- settings realtime hub i WebSocket broadcast bridge;
- config-versioning collect/apply snapshot tok;
- install wizard direktni setting writeri i read-only ključevi;
- authentication/session/CAPTCHA/rate-limit/read-only potrošači;
- SMTP, inbound e-mail, directory, Teams, webhook i redaction secret potrošači;
- E2E 11, 16, 22, 23 i 43 te svih 28 direktnih spec fajlova.

## 3. Arhitektura i konfiguracijski lifecycle

### 3.1. Registry

`applicationSettings` sastavlja definicije iz 55 datoteka. Svaka definicija nosi:

- stabilni key, kategoriju, opis i i18n metadata;
- `public`, `private` ili `secret` visibility;
- boolean/number/string tip;
- default, required i allowed-values pravila;
- opcionalni custom `assertValue`;
- dependency uslove (`equals`, `oneOf`, `isSet`, `notEmpty`);
- inactive vrijednost i `readOnly` UI oznaku.

Startup validator odbija duple ključeve, pogrešne visibility/category/type/default kombinacije, nepoznate dependency ključeve i nevažeću metadata strukturu.

### 3.2. Read

- `GET /settings/public` traži autentifikovanu sesiju i vraća samo public vrijednosti.
- `GET /settings` traži ADMIN role key i vraća cijeli registry.
- Secret registry entry vraća samo `isSet` i `[REDACTED]`; default i stvarna vrijednost nisu izloženi.
- Private non-secret vrijednosti vraćaju se u cijelosti.
- Interni kod mora za secret koristiti `getSecretForInternalUse`; `getSetting` eksplicitno odbija secret definiciju.
- Unutar requesta čita se jedan snapshot cijele `AppSetting` tabele; cross-request snapshot se lokalno ponovo koristi do pet sekundi.

### 3.3. Single i batch write

- `PUT /settings` i `/settings/batch` traže ADMIN + `settings.write`;
- razlog je obavezan i limitiran;
- batch ima 1–50 distinct ključeva;
- svi keyevi i vrijednosti validiraju se prije writea;
- trenutni state, projected state, dependency reset i finalna dependency provjera rade se u jednoj DB transakciji;
- svaki eksplicitni key dobija change-log zapis; dependent reseti se navode u parent zapisu;
- nakon commita request-local snapshot se dopunjava i lokalni realtime događaj se objavljuje za odabrane ključeve.

### 3.4. Alternative write površine

Install wizard i config-versioning imaju direktne `AppSetting` write tokove. Cache helper postoji i koristi se na tim putanjama, ali jedinstveni registry/persistence gateway nije tehnički nametnut na nivou modela. Config snapshot izostavlja secret vrijednosti, što je pozitivno; njegov apply path direktno upsertuje non-secret keyeve, pa puna validacija/dependency/change-log odgovornost ostaje u modulu 30.

## 4. API/guard matrica

| Ruta                             | Guard           | Permission            | Response/efekat                                               |
| -------------------------------- | --------------- | --------------------- | ------------------------------------------------------------- |
| `GET /settings/public`           | session         | nema role zahtjeva    | sve effective public vrijednosti                              |
| `GET /settings`                  | session + ADMIN | nema read permissiona | puni registry; private vrijednosti, secret presence/redaction |
| `GET /settings/addons`           | session + ADMIN | nema read permissiona | stored add-on stanje                                          |
| `GET /settings/email-channel`    | session + ADMIN | nema read permissiona | e-mail channel konfiguracija bez passworda                    |
| `GET /settings/dependents?key=…` | session + ADMIN | nema read permissiona | projected reset lista                                         |
| `PUT /settings`                  | session + ADMIN | `settings.write`      | jedan key + eventualni reseti                                 |
| `PUT /settings/batch`            | session + ADMIN | `settings.write`      | 1–50 distinct keyeva atomski                                  |

Write je globalan: scoped assignment ne zadovoljava globalni `settings.write` bez scope-agnostic/unscoped granta. Read nije vezan za `settings.read` ili SuperAdmin i zato svaki ADMIN role holder vidi globalnu privatnu konfiguraciju.

## 5. Registry/value/dependency analiza

### Value validacija

- tip i allowed-values su centralizovani;
- broj odbija `NaN`, ali ne centralno `Infinity`; custom asserti pokrivaju mnoge, ne nužno sve brojčane definicije;
- string nema centralni max length; pojedine definicije imaju custom assert, druge ne;
- DTO `value` je `IsDefined`, a stvarni tip se provjerava registryjem;
- key DTO nema `MaxLength` iako unknown key brzo pada u registryju.

### Dependency model

Projected batch omogućava atomsko uključivanje parenta i dependenta. Gašenje parenta bez potvrđenog reseta pada; sa potvrdom resetuje samo trenutno aktivne dependente, zatim provjerava transitive stanje. Secret dependency može pitati samo `isSet`, ne čitati vrijednost.

Model nema globalni config revision niti row/advisory lock nad dependency closureom. Pod PostgreSQL default isolationom dvije transakcije mogu čitati isto početno stanje i pisati različite ključeve bez konflikta.

### Read-only semantika

Komentar tipa eksplicitno kaže da je `readOnly` metadata za UI, „not a new API rule“. Deset install-owned definicija imaju `readOnly:true`, ali persistence path ne provjerava oznaku. API stoga prihvata direktan PUT nad profilom, blueprintom, policy-pack zapisom, install step completion/skipped stanjem i checklist markerom.

## 6. Secret i privacy analiza

Registry i change log korektno rediguju secret vrijednost. Međutim:

- `AppSetting.value` je obični Prisma `Json`;
- `isSecret` i `scope=PRIVATE` su oznake, ne kriptografska zaštita;
- nema envelope encryptiona, KMS/Vault reference, key versiona ni rotation metadata;
- backup, read replica, SQL operator ili ORM dump vidi credential u čistom obliku;
- shared/request snapshot cijele tabele drži sve secre­te u process memory mapama;
- `[REDACTED]` nema write-side sentinel semantiku;
- secret update nema compare/rotation/grace ugovor.

Posebno osjetljive klase uključuju JWT signing secret, LDAPS bind credential, SMTP/Graph/Teams credentiale, webhook HMAC secret, CAPTCHA secret i certificate/private-key PEM.

## 7. Transakcije, concurrency i propagacija

- Batch DB write i njegovi change-log zapisi su atomski.
- Dependency reseti su dio iste transakcije.
- Nema config revisiona, ETaga, expected-version tokena ni optimistic concurrency.
- Dva administratora mogu tiho prepisati isti key; zadnji commit pobjeđuje.
- Parent/dependent write skew može proći pojedinačne finalne provjere i ostaviti globalno nevažeće stanje.
- `rememberSettingValue` invalidira samo shared cache trenutnog procesa.
- Druge instance konvergiraju tek poslije default 5.000 ms TTL-a.
- `SettingsRealtimeHub` je obični lokalni listener `Set`; nema Redis/pub-sub/outbox propagaciju.
- WebSocket broadcast zato nastaje samo na instanci koja je obradila write, osim ako deployment routing slučajno poveže sve klijente upravo na nju.
- Publish je poslije commita, optional i nedurable; listener failure/restart nema retry.

## 8. Privilege-escalation i sigurnosni uticaj

Direktan write bez `settings.write` nije pronađen kroz SettingsController. Međutim:

- OU-scoped ADMIN može čitati globalne private postavke jer read rute traže samo role key;
- writer može zaobići UI read-only zabranu direktnim API zahtjevom;
- promjena auth moda/JWT secreta ima cluster-neujednačen prozor;
- stale CAPTCHA/rate-limit/session/read-only postavka na drugoj instanci može privremeno zadržati slabiju sigurnosnu politiku;
- dependency write skew može ostaviti uključenu integraciju bez potrebnog credentiala ili uključenu security funkciju sa neusklađenim parentom;
- zamjena secreta literalom `[REDACTED]` može izazvati credential outage, a za JWT secret i promjenu session-validacije.

Nema P0 dokaza o neautentifikovanom secret exfiltrationu ili writeu. Secret read API se pravilno odvaja od običnog setting reada.

## 9. Testovi i izvršeni gateovi

### 9.1. Postojeći dokazi

Dvadeset osam spec fajlova pokriva:

- registry metadata i kategorije;
- type/default/allowed-values definicije;
- secret redakciju registryja i change loga;
- batch atomicity, razlog i distinct keyeve;
- dependency evaluate/preview/reset i transitive scenarije;
- settings snapshot TTL/read-after-write;
- settings.write authorization compatibility;
- addon/e-mail/reports/observability/security-session definicije;
- realtime payload klasifikaciju;
- dead routing setting housekeeping;
- HTTP module wiring.

Nedostaju direktni testovi za encryption-at-rest, read-only API enforcement, redacted-placeholder write, parallel dependency write skew, multi-instance cache/realtime propagaciju, scoped-ADMIN registry read i request-linked change audit.

E2E 16 i 23 pišu postavke; E2E 11 provjerava povezanu e-mail konfiguraciju/UI, a 43 privacy editor. Nema cluster/concurrency/secret-storage negativnog E2E dokaza.

### 9.2. Lokalni rezultat

```bash
npx jest --runInBand src/modules/settings
```

Rezultat:

- **28 suiteova otkriveno**;
- **13 suiteova prošlo**;
- **60/60 izvršenih testova prošlo**;
- **15 suiteova nisu kompajlirana** zbog nedostajućeg generated Prisma klijenta/enuma i posljedičnih `PrismaService` type grešaka.

Ovo nije zeleni gate. Blokada je isti checkout reproducibility problem evidentiran u modulima 01–06.

## 10. Pozitivni nalazi

1. Write rute traže eksplicitni `settings.write`, ne samo ADMIN role key.
2. Registry startup odbija duple/nekonzistentne definicije i nepoznate dependency reference.
3. Value type, allowed-values, default i custom assert pravila su centralizovani.
4. Batch je ograničen na 50 distinct ključeva i DB all-or-nothing.
5. Razlog je obavezan i change log je u istoj transakciji sa vrijednošću.
6. Secret se ne vraća kroz public/private API i rediguje se u registry/change-log prikazu.
7. Config snapshot namjerno ne uključuje secret vrijednosti.
8. Dependency engine podržava transitive reset i finalnu projected-state provjeru.
9. Request-local read-after-write snapshot se ažurira nakon uspješnog writea.
10. Security-sensitive realtime payload ne nosi vrijednost, samo key/visibility/time/session-invalidating oznaku.

## 11. Registar nalaza

| ID             | Severity | Naslov                                                                                        | Status   | Veličina |
| -------------- | -------- | --------------------------------------------------------------------------------------------- | -------- | -------- |
| BA-settings-01 | P1       | Secret vrijednosti se čuvaju kao plaintext JSON bez envelope encryptiona                      | zatvoreno (W3.24, [421](../implementation/421-w324-ba-settings-01-secret-envelope-encryption.md)) | L        |
| BA-settings-02 | P1       | Security konfiguracija i realtime događaj nisu cluster-atomic niti distribuirano invalidirani | zatvoreno (W3.25, [422](../implementation/422-w325-ba-settings-02-cluster-atomic-configuration.md)) | L        |
| BA-settings-03 | P1       | Concurrent dependency write skew može commitovati nevažeće globalno stanje                    | zatvoreno (W3.26, [423](../implementation/423-w326-ba-settings-03-serialized-configuration-writes.md)) | L        |
| BA-settings-04 | P2       | `readOnly` je samo UI metadata i API dopušta izmjenu install-owned ključeva                   | zatvoreno (W3.55, [461](../implementation/461-w355-ba-settings-04-install-owned-write-policy.md)) | M        |
| BA-settings-05 | P2       | Svaki ADMIN može čitati globalni private registry bez settings-read permissiona               | zatvoreno | M        |
| BA-settings-06 | P2       | `[REDACTED]` placeholder može biti pohranjen kao stvarni secret                               | zatvoreno (W3.56, [462](../implementation/462-w356-ba-settings-06-redaction-sentinel.md)) | S        |
| BA-settings-07 | P2       | Change log nema request ID korelaciju za configuration mutation                               | zatvoreno (W3.57, [463](../implementation/463-w357-ba-settings-07-settings-request-correlation.md)) | M        |
| BA-settings-08 | P2       | Automatski dependent reset nema zaseban per-key change-log zapis                              | zatvoreno (W3.58, [464](../implementation/464-w358-ba-settings-08-dependent-reset-history.md)) | M        |
| BA-settings-09 | P2       | Last-write-wins nema revision/ETag i može tiho izgubiti administratorsku izmjenu              | zatvoreno (W3.59, [465](../implementation/465-w359-ba-settings-09-settings-revision-etag-preview-token.md)) | M        |
| BA-settings-10 | P3       | Key/string/JSON vrijednosti nemaju jedinstvene centralne size granice                         | zatvoreno (W3.89, [475](../implementation/475-w389-ba-settings-10-central-value-budget.md)) | M        |
| BA-settings-11 | P3       | Realtime key allowlist je ručno održavana i ne prati registry metadata                        | zatvoreno (W3.90, [476](../implementation/476-w390-ba-settings-11-propagation-policy.md)) | S        |
| BA-settings-12 | P3       | Snapshot read put ne otvara secret envelope, pa HTTP čitanje vraća šifrat umjesto dešifrovane tajne | zatvoreno (W3.94, [480](../implementation/480-w394-ba-settings-12-snapshot-secret-read.md)) | S        |

## 12. Detaljni nalazi

### BA-settings-01 — Secret klasifikacija bez kriptografske zaštite

- **Dokaz:** `AppSetting.value Json` prima validirani secret direktno; `mapVisibilityToPersistence` postavlja samo `PRIVATE/isSecret=true`. Čitanje vraća plaintext internim loaderima. Nema ciphertext, nonce, key ID ili external secret reference.
- **Uticaj:** DB dump/read replica/SQL pristup ili backup kompromis otkriva signing, bind, SMTP, Graph, Teams, webhook i private-key credentiale. Jedan storage incident prelazi u authentication/integration compromise.
- **Korekcija:** envelope encryption sa versioniranim KEK/DEK ili external secret manager; ciphertext + key version u DB-u; stroga decryption boundary, rotation i backup/redaction politika.
- **Acceptance:** SQL/backup vidi samo ciphertext/reference; key rotation bez downtimea; application decrypt audit/metric; secret nikad ne ulazi u snapshot/export/log.
- **Owner:** security/platform + settings owner.

**Status (W3.24, 2026-12-05): zatvoreno.** [`421`](../implementation/421-w324-ba-settings-01-secret-envelope-encryption.md).
Tajna se šifruje **prije** `AppSetting` reda, u jednom sloju (`settings-secret-storage.ts`), kao `enc:v1:<iv>:<tag>:<ct>` (AES-256-GCM, slučajan 96-bitni IV po zapisu); `SELECT value`, dump i replica vide samo ciphertext. Ključ se uzima lancem: `SETTINGS_ENCRYPTION_KEY` (32 bajta base64 ili `base64:<bytes>`) → HKDF iz `MFA_ENCRYPTION_KEY` (label `service-desk:settings-secret:v1`) → development konstanta izvan productiona. Srednji red je ono što paket čini deploy-safe: postojeća instalacija šifruje od prvog upisa bez nove varijable, a production izvedeni ključ **uvijek** postoji jer boot bez `MFA_ENCRYPTION_KEY` ionako pada. Legacy plaintext redovi se čitaju nepromijenjeni i pretvaraju sljedećim upisom ili `secrets.js reencrypt-settings --apply` (CAS na `updatedAt`, `concurrent_skip` umjesto pregazivanja, `unreadable` se nikad ne prepisuje). Bez ijednog ključa upis tajne **pada** — nema tihog plaintext fallbacka — a neotvoriv envelope je greška, ne `undefined` (prazna tajna bi izgledala kao isključena integracija). Lista postavki ne dekriptuje uopšte (`[REDACTED]`/`isSet`). Signali: brojači `decrypts`/`failures` u procesu i audit `security.settings_secrets.reencrypted` pri rotaciji. **Nema migracije** — `value Json`, `isSecret` i `updatedAt` postoje od prve šeme. Dokaz: 27 novih unit testova (cipher 13, storage 8, rotacija 6) + PostgreSQL integracioni spec koji čita red sirovim SQL-om; instalacijski i change-log specovi podignuti sa „plaintext u redu" na „ciphertext + vrijednost se otvara ključem". KMS/secret manager ostaje otvoren (mjesto za njega je `readSettingsSecretKey`); centralne size granice su zatvorene u `W3.89` ([475](../implementation/475-w389-ba-settings-10-central-value-budget.md)).

### BA-settings-02 — Process-local konfiguracijska propagacija

- **Dokaz:** shared snapshot je process-local `WeakMap` sa default TTL 5 s; write resetuje samo lokalnu mapu. `SettingsRealtimeHub` je lokalni listener set bez broker/outboxa. Payload se objavljuje poslije commita optional chainingom.
- **Scenarij:** instanca A uključi read-only/CAPTCHA ili rotira JWT secret; instanca B nastavi koristiti staru vrijednost do TTL-a i njeni socket klijenti ne dobiju `settings.updated`.
- **Uticaj:** cluster istovremeno primjenjuje različitu auth/session/rate-limit/read-only politiku; sigurnosni enforcement zavisi od load balancera.
- **Korekcija:** monotoni config revision u DB-u, durable outbox i Redis/broker broadcast; critical request loader mora detektovati stale revision ili fail closed; realtime je izvedeni signal, ne izvor istine.
- **Acceptance:** dvije instance sa zagrijanim cacheom primjenjuju novu security vrijednost na prvom narednom zahtjevu; broker fault ima retry i vidljiv lag, bez starog-policy allowa.
- **Owner:** settings + platform/authentication owner.

**Status (W3.25, 2026-12-05): zatvoreno.** [`422`](../implementation/422-w325-ba-settings-02-cluster-atomic-configuration.md).
Tri sloja, svaki sa svojom ulogom. (1) **Durable revizija:** nova tabela `ConfigRevision` (jedan red, `BIGINT`) raste **unutar iste transakcije** kao upis postavki — `persistSettingValues`, `upsertInstallSetting`, `applySettingsSnapshot`; batch od pet ključeva je jedna revizija. (2) **Distribuirana invalidacija:** Redis Pub/Sub kanal `servicedesk:settings:updated` nosi `{version, originId, revision, entries[]}` poslije commita; svaka instanca odbacuje svoj listing **prije** nego primijeni događaje na hub (`SettingsRealtimeSubscriberService` u settings modulu, ne u websocket gateway-u, jer i worker čita postavke). Publikovanje je fail-open (500 ms, nikad ne obara snimanje), pretplata se retry-ja svakih 30 s postojećim `subscribeRedisChannel`, a nepotpuna poruka se odbija u cjelini. (3) **Bez starog-policy allowa:** sedam enforcement-kritičnih ključeva (read-only režim ×4, auth mode, CAPTCHA ×2) čita se **svježe u zahtjevu** na putu koji odlučuje (install marker je svjesno izostavljen: globalni guard ga čita na svakom zahtjevu, a latch može biti zastario samo u fail-closed smjeru — [423](../implementation/423-w326-ba-settings-03-serialized-configuration-writes.md) §6) — kritični read progura listing zahtjeva da bude svjež i odgovara iz njega (jedan `AppSetting` upit po zahtjevu, kao i prije), pa nova politika važi na prvom narednom zahtjevu i kad broker ne radi. Dokaz: 20 novih unit testova (uključujući dvije instance nad jednom bazom) + PostgreSQL integracioni spec. **Migracija `20271205100000_w325_config_revision` je aditivna i mora biti primijenjena prije rada novog koda** (in-transakcijski bump). `-09` (revision/ETag na API-ju) ostaje otvoren; revizija u bazi sada postoji kao osnova.

### BA-settings-03 — Dependency invariant nije concurrency-safe

- **Dokaz:** transakcija čita cijelu tabelu, projektuje state i provjerava finalni state, ali nema config revision/lock/serializable retry. Različiti key redovi ne stvaraju write conflict.
- **Scenarij:** A gasi parent i resetuje dependent prema snapshotu; B istovremeno uključuje dependent dok parent još izgleda aktivan. Oba finalna checka mogu proći u vlastitom snapshotu, a commit kombinacija ostavlja parent off/dependent on.
- **Uticaj:** enabled integracija/security funkcija bez potrebnog credentiala/provider parenta, neočekivani fail-open/fail-closed ili runtime outage.
- **Korekcija:** global/config-domain revision CAS ili serializable transaction sa retryjem; zaključati transitive dependency closure; finalno potvrditi expected revision pri commitu.
- **Acceptance:** parallel parent/dependent matrica završava validnim stanjem; jedan request dobija `CONFIG_STALE`, nikad oba uspjeha sa invariant violationom.
- **Owner:** settings/data owner.

**Status (W3.26, 2026-12-05): zatvoreno.** [`423`](../implementation/423-w326-ba-settings-03-serialized-configuration-writes.md).
Brava je red `ConfigRevision` iz W3.25: `lockSettingsWrites()` izvršava `SELECT ... FOR UPDATE` kao **prvu** naredbu settings transakcije, prije `readState`, pa se svi pisci postavki slažu u red i drugi čita ono što je prvi commitovao. Jedan red = nema kružnog čekanja, dakle nema deadlocka; brava je nad cijelim config domenom, što je nadskup od „transitive dependency closure". Preko toga ide optimistična provjera: `expectedRevision` se poredi **pod bravom**, pa zahtjev koji je odlučivao na zastarjelom stanju dobija `409 CONFIG_STALE` (`retryable: true`, `expectedRevision`/`actualRevision`, poruka „osvježi", ne „provjeri unos") i **ništa** nije upisano; odgovor upisa vraća novu `revision`. `runSettingsTransaction` retry-ja tačno jednom i samo `P2034`/`40001`/`40P01`; trajni konflikt je `CONFIG_STALE`, nikad 500. Dokaz: 11 novih unit testova + PostgreSQL integracija sa dvije konekcije koja izvršava matricu iz acceptance-a (dva pisca sa istom revizijom → tačno jedan commit; parent-off + dependent-on bez revizije → valjano finalno stanje). Nema nove migracije. `-09` (čitanje revizije preko API-ja) ostaje otvoren i potreban da bi ekrani slali `expectedRevision`.

### BA-settings-04 — Read-only nije server-side pravilo

- **Dokaz:** tip komentar kaže da je `readOnly` samo metadata; `persistSettingValues` ga ne provjerava. Deset install-owned ključeva označeno je read-only.
- **Uticaj:** direktni API klijent sa `settings.write` može falsifikovati install profile/blueprint/policy-pack i step/skipped/checklist bookkeeping, pa UI/readiness prikazuje stanje koje nije rezultat wizard akcije.
- **Korekcija:** owner/source metadata i server-side write policy; SettingsController odbija install-owned key, dok autorizovani install workflow koristi zaseban capability/internal command.
- **Acceptance:** PUT/batch read-only keya vraća stabilan 403/409; install owner path i dalje radi i auditira source.
- **Owner:** settings + install owner.

**Status (W3.55, 2027-01-19):** zatvoreno. [`461`](../implementation/461-w355-ba-settings-04-install-owned-write-policy.md).
Definicija sada nosi `writePolicy: 'registry' | 'workflow'`, a listing registryja iz toga **izvodi**
`readOnly` — jedna činjenica za ekran i za API. `persistSettingValues` provjerava politiku **prije**
validacije i prije transakcije: `source: 'admin'` (default, tj. `PUT /settings`, batch i
`apply-settings` CLI) na bilo koji od 41 `private.install.*` ključa vraća stabilan **403
`SETTING_READ_ONLY`** sa `details.keys`, a batch se odbija u cjelini. Čarobnjak, „Podesi kasnije“,
rerun i checklist pišu sa `source: 'install' | 'system'`, a change log tada nosi `writeSource` u
`after` snimci i kao diff liniju `add /writeSource` (običan admin upis ostaje bez tog polja).
Frontend mapira kod na `errors.settingReadOnly` (bs/en). Bez migracije. Dokaz:
`settings-read-only.spec` 8 (inventar, listing, pojedinačni upis, batch all-or-nothing, install put
sa izvorom u logu, admin put bez polja, 403 na obje HTTP rute, regresija običnog ključa).

### BA-settings-05 — Globalni private read za svaki ADMIN role key

- **Dokaz:** list/addons/email/dependents rute imaju class-level ADMIN, ali nemaju `settings.read`; list vraća sve private non-secret effective vrijednosti i secret key/isSet metadata.
- **Uticaj:** OU-scoped ADMIN dobija globalnu sigurnosnu/integracijsku topologiju, endpointove, tenant/config detalje, retention i feature policy izvan svoje administrativne odgovornosti.
- **Korekcija:** `settings.read` kao eksplicitni global/scope-agnostic permission ili SuperAdmin-only registry; niži admin dobija minimalni domen-specifični read DTO.
- **Acceptance:** scoped ADMIN bez globalnog settings-read dobija 403; odobreni reader i dalje vidi redigovan registry.
- **Owner:** settings + authorization owner.

### BA-settings-06 — Redaction sentinel nije zaštićen na writeu

- **Dokaz:** registry prikazuje literal `[REDACTED]`; `validateSettingValue` ga tretira kao običan string, a persistence ga upisuje kao secret. Nema keep-existing sentinel pravila niti zabrane rezervisane vrijednosti.
- **Uticaj:** generički form/batch echo može zamijeniti stvarni credential placeholderom i izazvati auth/integration outage; change log ostaje redigovan pa incident ne pokazuje pogrešnu vrijednost.
- **Korekcija:** secret update koristi eksplicitno `unchanged`/`replace`/`clear` command polje; rezervisani placeholder se nikad ne prihvata kao secret.
- **Acceptance:** round-trip registry payload ne mijenja secret; literal placeholder write pada; replace/clear imaju eksplicitni audit action.
- **Owner:** settings API/security owner.
- **Status (W3.56, 2027-01-20):** zatvoreno. [`462`](../implementation/462-w356-ba-settings-06-redaction-sentinel.md).
  Marker se odbija za **svaki** ključ u `persistSettingValues` (prije transakcije, za API, batch, CLI i
  čarobnjak) sa **400 `SETTING_VALUE_RESERVED`**; upis je komanda (`replace` default / `clear` /
  `unchanged`) sa **`SETTING_WRITE_COMMAND_INVALID`** za kontradikciju, a odgovor nosi `clearedKeys` i
  `unchangedKeys`. `clear` briše red (secret postaje *unset*) i u change log ide kao **`delete`** sa
  praznim `after`; `clear` bez reda je no-op bez zapisa. `apply-settings` CLI odbija paket sa markerom
  prije prvog upisa. Bez migracije. Dokaz: `settings-redaction-sentinel.spec` 12 (uključujući
  bajt-identičan envelope poslije round-tripa i redigovan `before` kod `delete`) i `apply-settings.spec` +1;
  suite `settings`+`cli`+`install`+`setup-checklist`+`change-log` 911 prošlo / 35 preskočeno.

### BA-settings-07 — Nema request-linked audit korelacije

- **Dokaz:** controller čita actor ID i reason, ali ne request ID; `SettingsMutationInput` i `recordChangeLog` poziv ga ne nose.
- **Uticaj:** kritična configuration promjena ne može se pouzdano povezati s HTTP zahtjevom, gateway/WAF tragom, SuperAdmin bypassom ili incident timelineom.
- **Korekcija:** mutation context uključuje request ID/correlation ID i source; change-log schema/payload ga čuva ili povezuje s audit eventom u istoj transakciji.
- **Acceptance:** svaki settings write i reset ima isti request ID kroz API, DB log i realtime/outbox event.
- **Owner:** settings + change-log/audit owner.
- **Status (W3.57, 2027-01-27):** zatvoreno. [`463`](../implementation/463-w357-ba-settings-07-settings-request-correlation.md).
  Novi `settings-mutation-correlation.ts` razrješava **jedan** `requestId` po operaciji: eksplicitni
  (`SettingsMutationInput.requestId`, job/CLI) → ambijentalni `x-request-id` → generisan
  `settings-<kind>:<uuid>`; nikad `null`. Id ide kroz **API odgovor** (`requestId`), **svaki** change-log
  red (`replace`/`create`, `clear` = `delete`, roditeljski red koji nosi dependent reset) i **realtime**
  payload (`SettingsUpdatedRealtimePayload.requestId`, hub + socket + Redis bridge, tolerantno za starije
  poruke). `apply-settings` i `install-rerun` generišu jedan id za cijeli paket i ispisuju ga. Neispravan
  eksplicitan id je **400 `SETTING_REQUEST_ID_INVALID`** prije transakcije. Bez migracije. Dokaz:
  `settings-request-correlation.spec` 12 + integracioni spec 3 (kolona + `listChangeLogPage`), realtime
  spec +1/+1; suite `settings`+`cli`+`change-log` 636 prošlo / 38 preskočeno.

### BA-settings-08 — Dependent reset je samo parent metadata

- **Dokaz:** default reset koristi `writeSetting(...skipChangeLog:true)`, delete reset radi `deleteMany` bez vlastitog loga; parent log sadrži samo reset key i action.
- **Uticaj:** historija konkretnog dependent keya ne pokazuje ko/kada ga je promijenio; prije/poslije vrijednost i entity-centric query nisu dostupni, iako parent razlog postoji.
- **Korekcija:** jedan logical batch ID i per-key redigovani child change eventi povezani s parent entryjem; secret vrijednost ostaje skrivena.
- **Acceptance:** query po resetovanom keyu vraća actor/reason/request/batch/causedBy i redigovani before/after.
- **Owner:** settings + change-log owner.
- **Status (W3.58, 2027-02-03):** zatvoreno. [`464`](../implementation/464-w358-ba-settings-08-dependent-reset-history.md).
  Svaki reset piše **svoj** change-log red u istoj transakciji (isti razlog/akter; `delete` sa redigovanim
  `before` i praznim `after` za secrete i ključeve bez defaulta). Dijete imenuje uzrok trima vezama:
  `causationId` = **red** roditelja (`recordChangeLog` sada vraća `id`), `after.causedBy` = **ključ**
  roditelja, `after.batchId` = operacija (samo kad ima šta da se grupiše). `listChangeLogPage` vraća
  `causedBy` i `batchId` uz **jedan** dodatni upit za stranicu, i ne izmišlja subjekt ako red-uzrok ne
  postoji. Roditeljski `resetDependents` sažetak ostaje i sada je dvosmjeran. Bez migracije. Dokaz:
  `settings-dependent-reset-history.spec` 6, `change-log-causation-read.spec` 3, integracioni spec 2;
  suite 645 (settings/change-log/cli) + 1033 (install/privacy/security/…) prošlo.

### BA-settings-09 — Last-write-wins bez očekivane verzije

- **Dokaz:** registry response nema revision/updatedAt; PUT ne prima expected version; upsert slijepo prepisuje red. Preview dependents nije kriptografski/revision vezan za kasniji write.
- **Uticaj:** dva administratora ili preview→save prozor mogu tiho izgubiti noviju odluku; prikazani reset impact može zastarjeti prije potvrde.
- **Korekcija:** global/domain revision i ETag; preview token veže expected revision, keys, values, reset plan i actor; CAS u transakciji.
- **Acceptance:** drugi write sa starim ETagom pada bez value/log/realtime promjene; stale preview ne izvršava drugi reset plan.
- **Owner:** settings owner.

**Status (W3.90, 2026-10-29): zatvoreno.** [`476`](../implementation/476-w390-ba-settings-11-propagation-policy.md).
Politika je sada **metapodatak definicije**: `propagation: 'broadcast' | 'session' | 'silent'` (65 definicija; `public` se izvodi iz `visibility`), a `sessionInvalidatingKeys` i `securityCriticalSettingKeys` su isti obrazac (`propagation: 'session'`, `freshRead: true`) umjesto zasebnih spiskova. `assertSettingMetadata` pri **izgradnji registra** odbija nepoznatu politiku, `public` + `silent`/`session`, i ključ u praćenoj familiji (`notifications`, `edgeExtension`, `addons`, `readOnlyMode`, `auth.mode`, `auth.jwtSigningSecret`, `install.completedAt`) **bez** deklaracije — dakle nova critical definicija ruši boot, ne prolazi tiho. Broadcast se **nije promijenio**: istih 78 ključeva (13 public + 65 deklariranih) u istih 8 familija. Svježe čitanje i broadcast ostaju odvojene ose (CAPTCHA par je `freshRead` ali `silent`, kao i prije). Dokaz: `settings-propagation.spec.ts` **13 testova**, `jest settings/install/notifications/edge-extension/config-versioning/cli` **1269 prošlo / 0 palo**. Bez migracije.
- **Status (W3.59, 2027-02-03):** zatvoreno. [`465`](../implementation/465-w359-ba-settings-09-settings-revision-etag-preview-token.md).
  `GET /settings` nosi `ETag: W/"settings-<rev>"` (+ `no-store`); `GET /settings/revision` daje
  `{revision, etag}` za klijente bez zaglavlja; `PUT /settings` i `PUT /settings/batch` primaju `If-Match`
  (pobjedjuje tijelo, neslaganje → 400) i `previewToken`. `GET /settings/dependents` vraća envelope
  `{items, revision, token}`; token (base64url `{v,k,a,r,h}`) veže reviziju, ključ, aktera i digest
  sortiranog plana. Provjera je u transakciji **nakon** preračunatog plana i **prije** prvog upisa: stale
  revizija/plan → `409 SETTINGS_PREVIEW_STALE` (`revision_changed`/`plan_changed`), neupotrebljiv token →
  `400 SETTINGS_PREVIEW_INVALID`; ništa se ne upisuje (nema vrijednosti, change-log reda ni realtime
  događaja). Bez migracije. Dokaz: `settings-concurrency.spec` 15, integracioni spec 2 (PostgreSQL,
  `settings-preview-revision.integration.spec`), frontend `settings-api.revision.spec` 7 + hook/dialog +5; suite 656 (settings/change-log/cli) i 2018
  (frontend).

### BA-settings-10 — Centralni size budget nije potpun

- **Dokaz:** key ima samo MinLength; string value centralno nema MaxLength; `AppSetting.value` je neograničeni JSON scalar u ovom ugovoru. Custom asserti nisu obavezni za svaku string/number definiciju.
- **Uticaj:** privilegovani ili kompromitovani writer može poslati ekstremnu vrijednost, povećati snapshot/DB/change-log memory i realtime/config processing trošak. `Infinity` nema centralnu zabranu za number.
- **Korekcija:** registry zahtijeva size/range metadata; globalni key/string/body budget i finite-number provjera; specijalni PEM/JSON limiti po definiciji.
- **Acceptance:** oversized key/string/PEM/JSON i non-finite broj padaju kontrolisanim 400 prije transakcije.
- **Owner:** settings API owner.

**Status (W3.89, 2026-10-29): zatvoreno.** [`475`](../implementation/475-w389-ba-settings-10-central-value-budget.md).
Granice su sada **centralne i po vrsti sadržaja** (`settings-value-budget.ts`): `key` 128 znakova (DTO `@MaxLength` + provjera u `planSettingWrites` prije `requireDefinition`, pa preveliki ključ daje 400 o ključu, ne 404 o nepoznatom), `text` 4.096 znakova / 8.192 bajta, `json` 65.536 / 196.608 (default registry e-mail templatesa ima ~20,5 KB — zato je vrsta sadržaja, a ne veći text plafon), `pem` 32.768 / 32.768. `validateSettingValue` radi **tip → budžet → `assertValue`** prije transakcije, pa granica važi jednako za `PUT /settings`, batch, CLI, install profil i config-version import. `NaN`/`±Infinity`/van `Number.MAX_SAFE_INTEGER` padaju jednim centralnim pravilom (`SETTING_VALUE_TOO_LARGE`, 400), a odbijena vrijednost se **nikad** ne vraća u poruci — samo veličine. `contentKind` deklarira 8 definicija (7 `json`, 1 `pem`); registry-wide test čuva da budući ključ ne padne tiho na `text`. Dokaz: `settings-value-budget.spec.ts` **17 testova**, `jest src/modules/settings src/modules/config-versioning src/modules/install src/cli` **950 prošlo / 0 palo**. Bez migracije.

### BA-settings-11 — Realtime klasifikacija je paralelni ručni katalog

- **Dokaz:** `shouldBroadcastSetting` koristi prefix/equality allowlist nezavisan od registry definicije. Nova setting definicija može biti runtime važna, ali bez realtime signala ako developer ne promijeni drugi fajl.
- **Uticaj:** UI/session/config subscriber može ostati stale bez compile/startup greške; klasifikacija driftuje s rastom od 100+ ključeva.
- **Korekcija:** `realtimeImpact`/`invalidatesSession` metadata u definiciji, startup validator i coverage da svaki critical key ima eksplicitnu politiku.
- **Acceptance:** dodavanje critical definicije bez propagation metadata ruši registry test/startup.
- **Owner:** settings owner.

### BA-settings-12 — Snapshot read put ne otvara secret envelope

- **Dokaz:** `SettingsService.resolveValue` u HTTP zahtjevu odgovara iz `readSettingWithSnapshot` (sirovi `AppSetting.value` iz listinga cijele tabele) i ne provlači vrijednost kroz `readStoredSettingValue`; `validateStoredValue` samo validira tip. Za secret red u `enc:v1` formatu (W3.24) loaderi (npr. `LdapsSyncConfigurationLoader`) dobijaju envelope kao vrijednost — potvrđeno 2026-12-12: LDAPS „Test veze" vraća `INVALID_BIND_CREDENTIALS` uz tačne vrijednosti u bazi i ispravan TLS, a prolazi čim je red u bazi plaintext. Legacy plaintext redovi (prije W3.24) i `rememberSettingValue` (upisuje plaintext u istom zahtjevu) maskiraju defekt.
- **Uticaj:** svaki secret čitan u HTTP kontekstu nosi šifrat dalje — npr. LDAPS bind lozinka i DN; isti obrazac vrijedi za ostale non-critical secret-e čitane kroz request snapshot. Implementacija odstupa od vlastitog ugovora W3.24 („envelope se otvara, plaintext ide dalje" — [421](../implementation/421-w324-ba-settings-01-secret-envelope-encryption.md) §read).
- **Korekcija:** snapshot granu u `resolveValue` provući kroz `readStoredSettingValue` (kao readOne/critical grana); regresioni test — čitanje enkriptovanog secret reda u request kontekstu vraća plaintext. Bez migracije.
- **Acceptance:** enkriptovan secret red čitan preko `getSetting`/`getSecretForInternalUse` u HTTP zahtjevu daje dešifrovanu vrijednost; test pada bez popravke.
- **Owner:** settings owner.

## 13. Baseline score

| Presjek                  |   Težina | Ocjena | Ponderisano | Obrazloženje                                                          |
| ------------------------ | -------: | -----: | ----------: | --------------------------------------------------------------------- |
| Arhitektura              |      10% |   7,60 |        0,76 | snažan registry/service dizajn; alternativni writeri i lokalni hub    |
| API i ugovori            |      12% |   7,20 |        0,86 | typed/batch/reason ugovor; read-only/sentinel/revision praznine       |
| AuthN/AuthZ/scope        |      15% |   7,00 |        1,05 | write permission jak; globalni private read preširok                  |
| Poslovna pravila         |      13% |   7,30 |        0,95 | dependency engine kvalitetan, ali concurrency invariant nije zatvoren |
| Podaci i transakcije     |      13% |   6,40 |        0,83 | atomic batch/log; plaintext secret i bez revisiona                    |
| Sigurnost i privatnost   |      12% |   4,80 |        0,58 | credentiali plaintext i cluster policy inconsistency                  |
| Async/integracije        |       8% |   5,20 |        0,42 | local-only cache/realtime bez durable propagacije                     |
| Testovi                  |      10% |   7,00 |        0,70 | široki unit dokazi; nema ključnih cluster/concurrency/storage testova |
| Operativnost/performance |       7% |   3,50 |        0,25 | snapshot brz, ali nema revision/lag/rotation/request trace ugovora    |
| **Ukupno**               | **100%** |        | **6,39/10** | tri P1 nalaza ograničavaju baseline                                   |

Tačna ponderisana suma prikazanih presjeka je **6,39/10**; naslovna kanonska ocjena treba pratiti tu sumu bez ručne korekcije.

## 14. Fazni plan popravki

### Faza 0 — safety net

- DB-at-rest secret inspection i backup fixture;
- two-instance security setting/cache/realtime test;
- parallel parent/dependent i same-key write matrica;
- read-only API, scoped ADMIN read i redacted-placeholder test;
- request correlation, dependent child log i size boundary testovi.

### Faza 1 — secret storage i mutation contract

- envelope encryption/external secret reference;
- versionirani key ID i migration/backfill bez plaintext loga;
- eksplicitni secret unchanged/replace/clear command;
- dual-key/grace rotation za JWT i podržane integracije;
- memory/backup/support-bundle redaction provjera.

### Faza 2 — config revision i concurrency

- monotoni globalni ili domain revision;
- ETag/expected revision na registry/write/preview;
- serializable/CAS dependency transaction sa retryjem;
- stale preview/write stabilni kodovi;
- uključiti direktne install/config writer tokove u isti revision ugovor.

### Faza 3 — distribuirana propagacija

- outbox u istoj transakciji sa setting/change logom;
- Redis/broker invalidacija svih instance snapshotova;
- critical loader revision check/fail-closed;
- distributed `settings.updated` i session invalidation;
- lag/retry/dead-letter metrike.

### Faza 4 — authorization i ownership

- globalni `settings.read` permission ili SuperAdmin read;
- server-side owner/readOnly enforcement;
- zaseban internal capability za install/config restore;
- domain-minimal read DTO-i za niže admine.

### Faza 5 — audit i hardening

- request/source/batch correlation;
- per-key child change records za reset;
- registry propagation metadata umjesto ručnog allowlista;
- centralni size/range/finite budget;
- no-op i unchanged-secret semantika.

### Faza 6 — završna verifikacija

- svih 28 suiteova zeleno sa generated Prisma klijentom;
- ciljani E2E 11, 16, 22, 23 i 43 plus novi security scenariji;
- PostgreSQL serializable/concurrency matrica;
- multi-instance Redis/broker fault test;
- secret migration/rotation/rollback rehearsal i security review.

### 14d. Isporuka `BA-settings-12` (W3.94)

**Status: zatvoreno.** [`480`](../implementation/480-w394-ba-settings-12-snapshot-secret-read.md). Snapshot grana `resolveValue` više ne vraća sirovu kolonu: vrijednost iz listinga (i svježi red iz critical čitanja) ide kroz `readStoredSettingValue` prije validacije, pa `inside == outside` za svaki ključ. Od 21 `secret` definicije pogođeno je bilo 20 (`private.security.captcha.secretKey` čitan je kroz critical granu i nije bio pogođen); tabela po ključu i čitaocu je u članku §4. Regresija: `settings-secret-snapshot-read.spec.ts` (5) — **4 padaju bez popravke**. Uz paket ide `settings-secret-inventory` CLI (klasifikacija po redu, `--apply` sa `--confirm-key-id`/`--allow-development-key`, provjera čitanjem nazad, `concurrent_skip` umjesto pregazivanja) i istoimeni `workflow_dispatch` posao u `ci.yml` preko `E2E_DATABASE_URL`. Bez migracije; plaintext LDAPS bind red i dalje radi i prije i poslije popravke.

## 15. Rizik, rollback i acceptance

### Rizik implementacije

Secret encryption migracija je najosjetljivija: pogrešan key management može onemogućiti autentikaciju i sve integracije. Config revision mora obuhvatiti SettingsService, install i config-versioning bez split-brain writera. Uvođenje settings-read permissiona može promijeniti postojeći ADMIN UX. Dependency serializacija može povećati contention, ali settings writeovi su rijetki.

### Rollback

- encryption ide dual-read plaintext/ciphertext, zatim ciphertext write, verifikacija, tek onda plaintext uklanjanje;
- KEK prethodna verzija ostaje dostupna tokom kontrolisanog grace perioda;
- revision/event dual-write prije enforce-read;
- broker outage koristi DB revision fallback, ne povratak na TTL-only sigurnost;
- read authorization feature flag uz audit, bez ponovnog izlaganja secreta;
- rollback ne smije vratiti `[REDACTED]` kao credential niti izgubiti committed dependency state.

### Globalni acceptance

1. DB/backup/replica ne sadrži plaintext credentiale.
2. Sve instance primjenjuju critical setting na prvom narednom zahtjevu i dobijaju durable event.
3. Nijedan concurrent write ne može prekršiti dependency graph niti tiho prepisati noviji revision.
4. Read-only/install-owned key nije izmjenjiv javnim settings API-jem.
5. Scoped ADMIN bez settings-read ne vidi globalni private registry.
6. Secret round-trip ne mijenja vrijednost; replace/clear je eksplicitan.
7. Svaki write/reset ima actor, reason, request ID, source i batch correlation.
8. Svaka definicija ima eksplicitnu propagation i size/range politiku.

## 16. Traceability

| Nalaz          | Kod/dokaz                                   | Test                           | Faza  |
| -------------- | ------------------------------------------- | ------------------------------ | ----- |
| BA-settings-01 | AppSetting schema + persistence map         | ciphertext DB/backup test      | 0–1   |
| BA-settings-02 | settings snapshot + local realtime hub      | two-instance critical update   | 0–3   |
| BA-settings-03 | persist projected/final state bez revisiona | parallel dependency write      | 0–2   |
| BA-settings-04 | `settings-write-policy.ts` + registry       | direct PUT/batch read-only 403 | 0–4   |
| BA-settings-05 | controller read guard + registry response   | scoped ADMIN read denial       | 0–4   |
| BA-settings-06 | `settings-write-commands.ts` (sentinel + clear) | registry payload round-trip | 0–1/5 |
| BA-settings-07 | `settings-mutation-correlation.ts` + payload | request correlation            | 0–5   |
| BA-settings-08 | reset bez `skipChangeLog` + `causationId`   | child entity history           | 0–5   |
| BA-settings-09 | `settings-etag.ts` + `settings-preview-token.ts` | stale ETag/preview       | 0–5   |
| BA-settings-10 | DTO/value validator/schema                  | size/range boundaries          | 0–5   |
| BA-settings-11 | realtime prefix allowlist                   | critical metadata startup gate | 0–5   |
| BA-settings-12 | `settings-snapshot.ts` read put             | secret envelope decryption boundary | 0–5   |

## 17. Otvorene pretpostavke

- Database/storage layer nema transparentnu encryption funkciju vidljivu u aktuelnom Prisma/write kodu; infrastrukturni disk encryption nije zamjena za field-level credential zaštitu.
- Cross-instance TTL prozor je default pet sekundi; deployment može imati jednu instancu, ali enterprise modul i Redis/WebSocket arhitektura ne smiju pretpostaviti singleton.
- Config-versioning apply validacija i audit biće detaljno ocijenjeni u modulu 30; ovdje je zabilježeno da settings invariant nema jedinstvenu tehnički nametnutu write granicu.
- Install write ownership biće dodatno provjeren u modulu 31.
- Korisnik je potvrdio kompletan CI/Playwright prolaz, ali postojeća kolekcija nema storage, concurrency i multi-instance setting scenarije.
