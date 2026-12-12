# W3.90 — `BA-settings-11`: propagacija je dio definicije, ne drugi fajl

**Datum:** 2026-10-29
**Nalaz:** [`BA-settings-11`](../audits/07-settings.md#ba-settings-11--realtime-klasifikacija-je-paralelni-ručni-katalog) (Realtime klasifikacija je paralelni ručni katalog, P3)
**Veze:** [`W3.25`](422-w325-ba-settings-02-cluster-atomic-configuration.md) (realtime bridge), [`W3.26`](423-w326-ba-settings-03-serialized-configuration-writes.md) (critical read), [`W3.57`](463-w357-ba-settings-07-settings-request-correlation.md) (`requestId` u payloadu)
**Migracija:** **nema** — paket mijenja samo metapodatke registra i kod.

## 1. Defekt

`to-settings-realtime-payload.ts` je znao odgovor na „šta se broadcastuje" iz **druge liste**:

```ts
shouldBroadcastSetting(key) {
  return key.startsWith('public.') ||
    key.startsWith('private.readOnlyMode.') ||
    key.startsWith('private.notifications.') ||
    key.startsWith('private.edgeExtension.') ||
    key.startsWith('private.addons.') ||
    key === privateAuthMode || key === privateAuthJwtSigningSecret ||
    key === privateInstallCompletedAt;
}
```

Uz to je `sessionInvalidatingKeys` bio treći ručni spisak, a `securityCriticalSettingKeys`
(`W3.25`) četvrti. Nijedan nije bio čitan iz registra.

Posljedica: dodavanje definicije je bilo **compile-time sigurno**, a dodavanje ključa u listu je bila
navika. Nova `private.notifications.*` postavka se kompajlira, starta, sačuva — i ostane nijema. Otvoreni
socket i druga instanca drže staru vrijednost, i **ništa ne pada**: ni test, ni boot, ni log. Sa 532
definicije vjerovatnoća da svaki budući autor zapamti drugi fajl je nula.

## 2. Rješenje

### 2.1 Politika kao metapodatak definicije

```ts
export type SettingPropagation = 'broadcast' | 'session' | 'silent';
```

- **`session`** — broadcast **i** signal da postojeće sesije nisu više valjane (auth mode, signing secret):
  token izdat pod starim ključem nije „malo star", on je nevažeći.
- **`broadcast`** — `settings.updated` ide svim pretplatnicima; dugoživući socket i druga instanca vide
  novu vrijednost bez čekanja na refresh.
- **`silent`** — ništa; ekran osvježi pri navigaciji, dovoljno za vrijednost koju niko ne gleda uživo.

Default se izvodi iz **već obaveznog** metapodatka: `visibility === 'public'` → `broadcast` (javna
postavka se servira klijentima koji nisu prijavljeni — maintenance banner, brending, i18n; zastarjela
kopija je zastarjeli ekran). Sve ostalo je `silent` osim ako ne kaže drugačije — broadcastovati svih 532
ključa značilo bi buđenje svakog socketa zbog prefiksa tiketa.

### 2.2 Startup validator zatvara rupu

`assertSettingMetadata` (koji se izvršava pri **izgradnji registra**, dakle pri bootu) sada odbija:

1. **nepoznatu politiku** — `'sometimes'` ne smije tiho postati četvrta politika;
2. **`public` + `silent`** — javna postavka se servira anonimnim klijentima, pa „promjena o kojoj nikog
   ne obavijestimo" znači banner koji ostaje pogrešan; isto važi za `public` + `session` (javna postavka
   ne može poništavati sesije);
3. **ključ u praćenoj familiji bez deklaracije** — `private.notifications.*`, `private.edgeExtension.*`,
   `private.addons.*`, `private.readOnlyMode.*` i tri imenovana ključa (`auth.mode`,
   `auth.jwtSigningSecret`, `install.completedAt`) **moraju** reći svoju politiku; poruka imenuje ključ i
   traži polje.

Ta lista odlučuje samo **gdje je deklaracija obavezna**; šta se stvarno dešava čita se iz definicije, pa
se dvoje ne mogu razići. To je acceptance iz audita: dodavanje critical definicije bez propagacije ruši
registry (boot), a ne prolazi tiho.

### 2.3 Četiri spiska → jedan metapodatak

| prije | sada |
| --- | --- |
| prefix allowlist u `to-settings-realtime-payload.ts` | `propagation` na 65 definicija (+ `public` iz `visibility`) |
| `sessionInvalidatingKeys` (2 ključa) | `propagation: 'session'` na iste 2 |
| `securityCriticalSettingKeys` (7 ključeva, `W3.25`) | `freshRead: true` na istih 7 definicija |

`securityCriticalSettingKeys` ostaje izvezena kao ravni `Set` za read put — importovanje cijelog registra
u taj modul zatvara ciklus (`security-session-settings.ts` → `session-idle-timeout.loader` →
`settings.service` → `settings-critical-keys`) — ali je sada **provjereno testom**: ako se lista i
metapodaci raziđu, test pada. Drift je crveni test, ne zastarjela politika.

### 2.4 Dvije ose, ne jedna

Svježe čitanje i broadcast su **odvojeni**:

- CAPTCHA par je `freshRead: true` (zastarjela vrijednost mijenja **odluku** da li login traži captcha) i
  ostaje `silent` — nikad nije bio pushan i paket to ne mijenja;
- `readOnlyMode.*` je i jedno i drugo: politika se enforcea **i** prikazuje administratoru.

Paket ne mijenja **ni jedan** broadcastovani ključ: 78 ključeva prije i poslije (13 public + 65
deklariranih), iste familije. Mijenja se samo odakle odgovor dolazi.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `settings-propagation.spec.ts` (nov) | **13 testova** |
| `npx jest src/modules/settings src/modules/install src/modules/notifications src/modules/edge-extension src/modules/config-versioning src/cli` | **1269 prošlo / 0 palo** (51 skipped) |
| `tsc` / `lint` | 0 novih grešaka / 0 error |
| findings / Val 3 | **698 — 463 zatvoreno / 235 otvoreno**; Val 3 **83/86** |

Testovi:

1. rezolucija: deklaracija pobjeđuje, `public` daje `broadcast`, `private` bez deklaracije je `silent`,
   eksplicitni `silent` na praćenoj familiji je **odluka** a ne propust;
2. tri politike su zatvoren skup (`'broadcast+session'` nije politika);
3. dvije ose: `invalidatesSession` tačno za `session` ključeve;
4. **novi `private.notifications.*` bez politike ruši izgradnju registra** i poruka imenuje ključ;
5. lista praćenih familija pokriva iste ključeve koje je stara allowlista pokrivala, a obična postavka
   (`problems.numberPrefix`, `smtp.host`) je ne traži;
6. nepoznata politika i `public` + `silent`/`session` padaju;
7. `freshRead` mora biti boolean;
8. registry-wide: svaka definicija ima politiku; **78** broadcastovanih (13 public + 65 deklariranih) u
   tačno 8 familija; `session` tačno `auth.mode` + `auth.jwtSigningSecret`;
9. lista `securityCriticalSettingKeys` = definicije sa `freshRead: true`, i svaki freshRead ključ u
   praćenoj familiji je i broadcastovan;
10. payload nikad ne nosi vrijednost — tačno pet polja (`key`, `visibility`, `occurredAt`,
    `invalidatesSession`, `requestId`), a `silent` ključ vraća `null`.

## 4. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| `realtimeImpact`/`invalidatesSession` metadata u definiciji | §2.1: `propagation: 'broadcast' \| 'session' \| 'silent'` na 65 definicija |
| startup validator | §2.2: `assertSettingMetadata` pri izgradnji registra (boot) |
| coverage da svaki critical key ima eksplicitnu politiku | §2.2 tačka 3 + §3 test 4/5 |
| dodavanje critical definicije bez metadata ruši registry test/startup | §2.2 + §3 test 4 |
