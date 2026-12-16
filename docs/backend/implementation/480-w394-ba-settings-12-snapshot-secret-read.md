# W3.94 — `BA-settings-12`: snapshot read put otvara secret envelope

**Nalaz:** `BA-settings-12` (P3, audit [07 — settings](../audits/07-settings.md))<br>
**Datum:** 2026-10-29 · **Status:** zatvoreno<br>
**Migracija:** nema. `AppSetting` šema se ne mijenja; mijenja se mjesto na kojem se čita.

## 1. Šta je stvarno pokvareno

`SettingsService` ima tri grane čitanja i samo su dvije otvarale envelope:

| grana | put | prije W3.94 |
| ----- | --- | ----------- |
| security-critical ključ | `readCriticalSettingValue` → `readStoredSettingValue` | envelope se otvara ✔ |
| bez request konteksta (worker, boot, CLI) | `readSettingWithSnapshot` fallback → `readStoredValue` → `readStoredSettingValue` | envelope se otvara ✔ |
| **unutar HTTP zahtjeva (običan ključ)** | `readSettingWithSnapshot` → **sirovi `AppSetting.value` iz listinga** | **šifrat ide dalje ✘** |

Listing čita kolonu, ne vrijednost postavke: `findMany({ select: { key, value } })`. W3.24 je zato uveo
`readStoredSettingValue` kao jedinu tačku koja zna da je `secret` red ciphertext, ali snapshot grana ga je
preskočila i vratila `enc:v1:<iv>:<tag>:<ct>` kao da je to vrijednost postavke.

**Reprodukcija** (non-prod, `private.auth.ouMappingOverridesJson`, 2026-10-29):

```
stored   = enc:v1:IPC3…            (SELECT value FROM "AppSetting")
outside  = {"a":1}                 (bez request konteksta)
inside   = enc:v1:IPC3…            (runWithRequestId → HTTP putanja)
```

Dvije stvari su defekt **maskirale** i zato je prošao kroz W3.24 review:

1. `rememberSettingValue` upisuje **plaintext** u snapshot istog zahtjeva — ko upiše pa pročita u istom
   zahtjevu (instalacijski wizard) vidi ispravnu vrijednost;
2. legacy redovi upisani prije W3.24 nisu envelopovani, pa se čitaju kao plaintext u obje grane.

## 2. Procjena opravdanosti nalaza

**Nalaz je opravdan i reprodukovan; nije kozmetički.** Tri razloga:

1. **Kršenje vlastitog ugovora.** [421](421-w324-ba-settings-01-secret-envelope-encryption.md) §read tvrdi
   „`SettingsService.resolveValue` → `readStoredSettingValue` … plaintext ide dalje u validaciju, change-log
   diff i interne loadere". Snapshot grana to nije radila; dokumentacija je opisivala namjeru, ne kod.
2. **Funkcionalni kvar, ne samo pogrešan tip.** Loaderi validiraju vrijednost: JSON tajne
   (`ouMappingOverridesJson`, `reports.packsJson`, `security.redaction.patternsJson`,
   `ticket.approvals.requiredByServiceJson`, `workflow.requiredFields.byServiceJson`) padaju na parsiranju,
   a LDAPS bind dobija šifrat kao lozinku → `INVALID_BIND_CREDENTIALS` uz tačne podatke u bazi.
3. **Tiha degradacija ključnog materijala.** `JwtSigningSecretLoader` uzima tajnu kroz isti put; u HTTP
   zahtjevu potpisuje **envelope stringom**. To ne pada odmah (isti šifrat u svim instancama dok se red ne
   prepiše), ali čim se red re-enkriptuje (rotacija ili običan save tajne), potpisni ključ se promijeni i sve
   sesije padaju. Operaterova vrijednost se pri tome uopšte ne koristi.

**Zašto ipak P3, a ne viši:** nema curenja tajne — šifrat je i dalje tajna; kvar je „pogrešna vrijednost
umjesto prave", vidljiv u prvom testu integracije (LDAPS „Test veze") i popravlja se bez migracije i bez
promjene podataka.

## 3. Korekcija

`resolveValue` više ne propušta sirovu kolonu ni u jednoj grani: vrijednost iz listinga (i svježi red iz
critical čitanja) ide kroz novu privatnu tačku `openStoredValue`, koja je tanki omotač oko
`readStoredSettingValue` — iste funkcije koju `readStoredValue` već koristi. Snapshot može držati **obje**
reprezentacije (listing drži ono što kolona drži, `rememberAfterWrite` drži plaintext upravo upisanog), a
`readStoredSettingValue` je funkcija koja obje prima bez pogađanja: envelope se otvara, ne-envelope se vraća
nepromijenjen.

Posljedice koje su namjerne:

- unutar zahtjeva i izvan njega sada daju **istu** vrijednost za isti ključ;
- neotvoriv envelope je **greška**, nikad šifrat i nikad prazan string (prazna tajna bi izgledala kao
  isključena integracija);
- legacy plaintext red se i dalje čita nepromijenjen — popravka ga ne dira, samo ga više ne maskira.

## 4. Tabela pogođenih ključeva

Registry ima **21** definiciju sa `visibility: 'secret'`. Jedna ide kroz critical granu i **nije bila
pogođena**; ostalih **20** je čitano kroz snapshot put. „Šta se vidi prije fixa" važi za HTTP zahtjev;
izvan zahtjeva (worker, boot, CLI) svi su radili ispravno.

| # | Ključ u bazi | Čita ga | Prije fixa u HTTP zahtjevu |
| - | ------------ | ------- | -------------------------- |
| 1 | `private.announcements.teamsWebhookUrl` | `announcement-teams-url.ts` | šifrat kao URL → „test webhook" ne šalje |
| 2 | `private.assets.reminders.recipients` | `asset-reminders.service.ts` | šifrat kao lista primalaca |
| 3 | `private.auth.adBindDn` | `ldaps-sync-configuration.loader.ts` | šifrat kao DN → bind pada |
| 4 | `private.auth.adBindPassword` | `ldaps-sync-configuration.loader.ts` | **šifrat kao lozinka → LDAPS „Test veze" pada** |
| 5 | `private.auth.azureClientId` | `entra-authentication-configuration.loader.ts` | šifrat kao audience → Entra login odbija token |
| 6 | `private.auth.azureTenantId` | `entra-authentication-configuration.loader.ts` | šifrat kao tenant → issuer validacija pada |
| 7 | `private.auth.jwtSigningSecret` | `jwt-signing-secret.loader.ts` | potpisivanje šifratom; re-enkriptovanje ruši sesije |
| 8 | `private.auth.ouMappingOverridesJson` | `ldaps-sync-configuration.loader.ts` | `JSON.parse` šifrata pada |
| 9 | `private.inbound.graph.clientSecret` | `inbound-email-configuration.ts` | šifrat kao client secret → Graph auth pada |
| 10 | `private.inbound.imap.password` | `inbound-email-configuration.ts` | šifrat kao IMAP lozinka |
| 11 | `private.integrations.teams.botAppSecret` | `teams-configuration.service.ts` | šifrat u bot credentialu |
| 12 | `private.integrations.teams.botCertificatePem` | `teams-configuration.service.ts` | šifrat kao PEM → TLS/bot auth pada |
| 13 | `private.ops.alerts.teamsWebhookUrl` | `ops-configuration.loader.ts`, `announcement-teams-url.ts` | šifrat kao ops webhook |
| 14 | `private.reports.packsJson` | `reports-configuration.loader.ts` | `JSON.parse` šifrata pada |
| 15 | `private.security.auditWebhook.secret` | `security-audit-webhook.delivery.ts` | šifrat u `Authorization` zaglavlju SIEM-a |
| 16 | `private.security.auditWebhook.secretPrevious` | `security-audit-webhook.delivery.ts` | isto, za vrijeme rotacije |
| 17 | `private.security.captcha.secretKey` | `login-captcha.service.ts` | **nije pogođen** — critical grana (W3.26) otvara envelope |
| 18 | `private.security.redaction.patternsJson` | `ticket-redaction-configuration.loader.ts` | `JSON.parse` šifrata pada → redakcija bez uzoraka |
| 19 | `private.smtp.password` | `load-email-channel-configuration.ts` | šifrat kao SMTP lozinka → mail padne |
| 20 | `private.ticket.approvals.requiredByServiceJson` | `ticket-approvals-configuration.loader.ts` | `JSON.parse` šifrata pada |
| 21 | `private.workflow.requiredFields.byServiceJson` | `ticket-required-fields-configuration.loader.ts` | `JSON.parse` šifrata pada |

**Ko može „prestati raditi" poslije fixa:** nijedan od ovih. Fix samo otvara envelope; red koji je radio
prije (plaintext) radi i dalje, red koji je bio šifrat sada daje pravu vrijednost. Jedina klasa koja se
**mijenja** je red koji nijedan konfigurisani ključ ne otvara: prije fixa je vraćao šifrat (i „radio" na
pogrešan način), poslije fixa je greška — što je i ugovor W3.24 (fail-closed). Za takav red treba
`SETTINGS_ENCRYPTION_KEY_PREVIOUS`, a ne popravka podataka.

## 5. Inventar i popravka baze

Uz fix ide alat koji odgovara na pitanje „u kojem stanju je svaki secret red" i, kad se traži, to stanje
dovodi u red **provjereno**:

```
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh settings-secret-inventory  # read-only inventar
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh settings-secret-inventory --apply \
  --confirm-key-id <key_id iz dry runa> --reason "..." --operator admin@example.invalid \
  --confirm "settings-secret-inventory@staging:<target-fingerprint>"
```

- **klasifikacija po redu**: `ok` (envelope koji otvara trenutni ključ), `previous-key` (otvara ga samo
  prethodni ključ → rotacija započeta), `unreadable` (nijedan ključ), `malformed` (oblik nije envelope),
  `plaintext` (upis prije W3.24 ili rukom upisan red), `empty`, `non-string`;
- **`key_source`** (`explicit` / `mfa-derived` / `development`) je u izlazu, jer razvojni fallback ključ
  piše envelope koje otvara samo instalacija bez ključa;
- **`--apply`** traži `--confirm-key-id` (prvih 12 hex SHA-256 trenutnog ključa) i `--reason` za audit; bez
  njih ne piše ništa, a s `key_source=development` odbija upis dok se ne doda `--allow-development-key`;
- **provjera poslije pisanja**: svaki prepisani red se **pročita nazad i dešifruje**, a plaintext se poredi
  sa plaintextom pročitanim prije upisa. Nešto što se ne otvori ili se otvori u drugu vrijednost ide u
  `failed` i komanda vraća 1;
- **šta se ne dira**: `unreadable` / `malformed` / `non-string` redovi se nikad ne prepisuju (to bi bio
  gubitak jedine kopije), samo se prijave; `ok` i `empty` ostaju netaknuti (uključujući `updatedAt`);
- **konkurentna izmjena**: upis je compare-and-set na `updatedAt`; red koji je neko izmijenio u međuvremenu
  ide u `concurrent_skip`, nikad se ne pregazi.

**Korisnikov plaintext LDAPS bind (`private.auth.adBindPassword`).** Dvije stvari ga drže ispravnim:
(1) fix ga čita kao plaintext kao i prije — ne dira se; (2) ako ga skripta envelopuje, to je jedini upis
koji ga mijenja, radi se svjesno (`--apply` + potvrđen `key_id`), i tek poslije provjere da se iz novog reda
dešifruje **isti** plaintext. Dokaz je u testu
`settings-secret-inventory.spec.ts › encrypts the hand-entered plaintext row and proves it still reads back`
— poslije popravke `readStoredSettingValue` vraća istu lozinku, a red klasifikuje kao `ok`.

**Preko `gh`:** `ci.yml` ima `workflow_dispatch` posao `settings-secret-inventory`
(`settings_secret_inventory=true`, uz `confirm_e2e_database_read_only=true`) koji isti alat pušta na
`E2E_DATABASE_URL`, sa istim SSH tunnelom i istim odbijanjem kao read-only service-form inventar. Popravka
je `settings_secret_inventory_apply=true`, a bez `SETTINGS_ENCRYPTION_KEY`/`MFA_ENCRYPTION_KEY` u secrets
posao **odbija** upis osim uz eksplicitno `settings_secret_inventory_allow_development_key=true`. Nijedan
izlaz ne sadrži vrijednost tajne — samo ključ, stanje i brojeve.

## 6. Dokazi

| Dokaz | Rezultat |
| ----- | -------- |
| `settings-secret-snapshot-read.spec.ts` | 5 testova: `inside == outside`, ponovljeni listing kroz dva request id-a, plaintext LDAPS red, JSON tajna, fail-closed na strani ključ |
| isti spec **bez** popravke | **4 od 5 padaju** (`inside` = `enc:v1:…`, neotvoriv envelope vraćen umjesto greške) — regresija je stvarna, ne deklarisana |
| `settings-secret-inventory.spec.ts` | 7 testova: klasifikacija svih sedam stanja, `previous-key` rotacija, plaintext→envelope sa provjerom nazad, nediranje neotvorivog reda, `concurrent_skip`, odbijanje bez ključa |
| `settings-secret-inventory.cli.spec.ts` | 6 testova: `--apply` bez `--confirm-key-id`/`--reason` odbijen, `--allow-development-key` samo uz `--apply`, exit 2 bez `DATABASE_URL` |
| `npx jest src/modules/settings src/cli/settings-secret-inventory` | **51 suite / 319 testova prošlo** (14 skipped, 0 palo) |
| `npx tsc --noEmit -p tsconfig.json` | 0 novih grešaka (3 postojeće TS2835 u `announcement-delivery.spec.ts`, `settings-cluster.spec.ts`, `user-delete-audit.spec.ts`) |
| `npx eslint` (6 izmijenjenih i novih fajlova) | čisto |
| frontend audit katalog | 6 novih metadata polja (`failed`, `keyId`, `keySource`, `repaired`, `untouched`, `verified`) u `knownAuditMetadataFields` + `bs`/`en` labele; `npx vitest run src/i18n/admin-ops-i18n-coverage.spec.ts` **16/16** |

## 7. Šta nije dirano, rizici i rollback

- **Nema migracije** i nema promjene šeme; rollback je vraćanje jednog fajla (`settings.service.ts`) —
  podaci ostaju čitljivi u oba smjera jer plaintext redovi rade i sa i bez fixa.
- **Nije dirano:** `readStoredValue`, `persist-setting-value.ts`, `settings-snapshot.ts` (keš i TTL),
  critical grana i `rememberAfterWrite`. Fix je u jednoj metodi i jednoj novoj privatnoj tački.
- **Nije dirano:** `secrets.js reencrypt-settings` (W3.24 rotacija) — novi CLI ga ne zamjenjuje nego dodaje
  per-key inventar i provjeru; oba pišu audit `security.settings_secrets.reencrypted`.
- **Rizik koji ostaje:** šifrat u `JwtSigningSecretLoader` znači da je do sada izdat JWT potpisan šifratom,
  a ne operaterovom tajnom. Poslije fixa potpisni ključ je prava vrijednost, pa sesije izdate prije
  deploya **padaju** (jednokratni efekat, ispravno ponašanje: ključ se mijenja u onaj koji je konfigurisan).
- **Otvoreno, svjesno:** `SettingsService.resolveValue` i dalje ima tri grane; spajanje u jedan put sa
  eksplicitnim `secret` argumentom je refaktor, ne nalaz — nije rađen u P3 paketu.

## 9. Stanje u e2e bazi (2026-10-29)

Prvi stvarni prolaz alata, preko `gh`: `workflow_dispatch` `ci.yml` na `master` sa
`settings_secret_inventory=true` + `confirm_e2e_database_read_only=true` (run `49144322526`, posao
`Settings secret inventory`, check-run `Settings secret inventory summary`). Izlaz je objavljen kao
check-run summary jer Actions log blob storage nije dostupan iz analitičkog sandboxa — REST API jeste.

```
settings-secret-inventory: 7 secret row(s) · key_id=b32d995169d9 · key_source=mfa-derived · apply=no
private.auth.adBindDn                          plaintext     2026-12-13T00:23:54.110Z
private.auth.adBindPassword                    plaintext     2026-12-13T00:23:54.185Z
private.auth.jwtSigningSecret                  plaintext     2026-10-17T06:53:55.092Z
private.inbound.imap.password                  plaintext     2026-10-21T18:10:46.427Z
private.smtp.password                          plaintext     2026-10-21T18:10:05.545Z
private.security.auditWebhook.secret           ok            2026-12-07T09:08:26.549Z
private.assets.reminders.recipients            empty         2026-10-30T06:52:49.428Z
counts: unreadable=0 malformed=0 non-string=0 previous-key=0 plaintext=5 ok=1 empty=1
```

Šta to znači:

- **nijedan red nije neotvoriv** (`unreadable=0`, `malformed=0`) — aplikacija danas čita svih 7, pa fix
  ništa ne kvari, a i korisnikov `private.auth.adBindPassword` je i dalje plaintext i i dalje radi;
- jedini envelopovani red (`private.security.auditWebhook.secret`, `ok`) **otvara se ključem koji koristi
  i CI**, što je nezavisna potvrda da je `key_source=mfa-derived` ključ isti onaj pod kojim aplikacija piše
  (MFA-derived, bez `SETTINGS_ENCRYPTION_KEY`);
- pet plaintext redova je **higijena, ne kvar** — `W3.24` ih čita nepromijenjene, a `--apply` ih envelopuje.

**Popravka nije izvršena u ovom paketu, svjesno.** `--apply` bi zamijenio plaintext LDAPS red envelopeom;
ako se u trenutku izvršenja na stacku vrti build stariji od ovog paketa, taj isti red bi se čitao kao šifrat
i bind bi pao — tačno kvar koji korisnik zabranjuje. Redoslijed je zato: potvrdi da je `master` (`077a9b3c`
ili noviji) deployan, pa pusti popravku kroz `workflow_dispatch` (`settings_secret_inventory_apply=true`);
prvo potvrdi staging fingerprint iz prethodnog read-only prolaza i dostavi operator email i typed target phrase.
Na deployment hostu ekvivalentni poziv prolazi kroz operator image:

```
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh settings-secret-inventory --apply \
  --confirm-key-id b32d995169d9 --reason "W3.24 backfill" --operator admin@example.invalid \
  --confirm "settings-secret-inventory@staging:<target-fingerprint>"
```

Komanda odbija upis sa drugim `key_id`, odbija `key_source=development` bez `--allow-development-key`, i
svaki prepisani red provjerava čitanjem nazad (plaintext prije == poslije). Ako ijedan ne prođe, izlaz je 1
i `failed` imenuje ključ — ništa se ne „popravlja u tišini".

## 10. Prvi `--apply` na živom stacku (2026-10-29) i popravka audit ugovora

Operater je pustio popravku na svom stacku kroz tadašnji runner-side CLI poziv (prije W1.17 image boundary promjene), sa `--confirm-key-id b32d995169d9`, razlogom `W3.24 backfill` i `key_source=mfa-derived`; ta istorijska putanja nije preporučena za nove operacije:

```
repair: repaired=5 verified=5 concurrent_skip=0 failed=0 untouched=0
settings-secret-inventory failed: AUDIT_METADATA_FIELD_NOT_ALLOWED:security.settings_secrets.reencrypted:keyId
```

**Redovi su zdravi, ispis je bio preuranjen — i to je bio pravi defekt.** Popravka je prošla u cjelini
(5/5 prepisano i pročitano nazad, 0 preskočenih, 0 palih; `empty` red se s pravom ne dira), ali je
`recordAuditEntry` odbio zapis jer je schema akcije dozvoljavala samo
`alreadyCurrent|concurrentSkip|reason|reencrypted|unreadable|via`, a CLI je pisao i `keyId`, `keySource`,
`repaired`, `verified`, `untouched`, `failed`. Gora polovina: zapis se pisao **samo ako je nešto
prepravljeno**, pa je ponovni `--apply` (koji nema šta da popravi) bio jedini put do zapisa — a taj put je
tada takođe mogao ostati bez zapisa. Tajna prepisana bez traga u auditu nije prihvatljiv ishod.

Popravka (`W3.94a`):

- schema `security.settings_secrets.reencrypted` proširena na **11 dozvoljenih polja**
  (`alreadyCurrent, concurrentSkip, failed, keyId, keySource, reason, reencrypted, untouched, unreadable,
  verified, via`) — sve brojevi ili zatvoren vokabular; `keyId` je 12-hex fingerprint ključa, nikad
  materijal, i tako je i zapisano u komentaru registra;
- audit zapis se piše na **svaki** `--apply` (kao `secrets.js reencrypt-settings`), ne samo kad je
  `repaired > 0` — no-op prolaz je i dalje operaterova radnja nad ključem i sada može da zatvori zapis;
- metadata se sklapa u izvezenoj `repairAuditMetadata(...)`, da bi spec mogao da je provjeri **protiv
  stvarnog `prepareAuditEntry`**, a ne protiv ručno prepisane liste;
- ako zapis i dalje padne, CLI kaže tačno šta je stanje („redovi su popravljeni i verifikovani,
  `repaired=N verified=N`, zapis odbijen: …") i vraća **1** — ne tvrdi više „failed" za redove, ne krije
  uzrok.

Dokaz: `src/cli/settings-secret-inventory.cli.spec.ts` 7/7 (novi test prolazi kroz `prepareAuditEntry`),
`audit-action-schema-registry.spec.ts` + `audit-event-policy.spec.ts` 27/27, `settings-secret-inventory`
7/7, `settings-secret-snapshot-read` 5/5, `change-log-mutation-coverage` 12/12; `tsc --noEmit` čist.

**Za operatera:** stanje baze je već uredno — pet redova je envelopovano istim (MFA-derived) ključem i
pročitano nazad, `unreadable=0`, LDAPS bind radi. Preostaje samo da se, na buildu sa ovom popravkom, pusti
`--apply` još jednom: sada je to no-op nad redovima i upisuje nedostajući audit zapis.

## 8. Traceability

- nalaz: `BA-settings-12` → ovaj dokument; audit [07](../audits/07-settings.md) §11 (status) i §14d (isporuka);
- kod: `backend/src/modules/settings/settings.service.ts` (`resolveValue`, `openStoredValue`),
  `backend/src/modules/settings/settings-secret-inventory.ts`,
  `backend/src/cli/settings-secret-inventory.ts` (+ `cli:settings-secret-inventory` u `package.json`),
  `.github/workflows/ci.yml` (posao `settings-secret-inventory`);
- ugovor iz [421](421-w324-ba-settings-01-secret-envelope-encryption.md) §read sada vrijedi za sve tri grane.
