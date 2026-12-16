# W3.24 — `BA-settings-01`: tajne postavke su šifrovane u bazi, ne plaintext JSON

**Datum:** 2026-12-05
**Nalaz:** [`BA-settings-01`](../audits/07-settings.md#ba-settings-01--secret-klasifikacija-bez-kriptografske-zaštite) (P1, `settings`)
**Veze:** audit 07 §5, §11 red 01; [`W3.23`](420-w323-ba-security-audit-webhook-02-activation-watermark.md) (ista tabela `AppSetting`), `ops/runbook/rotacija-tajni.md` §C2

## 1. Nalaz

`mapVisibilityToPersistence` je za `visibility: 'secret'` postavljao samo dvije stvari: `scope = PRIVATE` i `isSecret = true`. Vrijednost je ostajala u `AppSetting.value` kao običan JSON string — SMTP lozinka, JWT signing secret, bind lozinka direktorija, webhook HMAC tajna, Graph/Teams tokeni. Kontrola pristupa je bila **u aplikaciji**, a ne u podacima:

- `pg_dump`, read replica, backup u object storageu i svaki SQL pristup vidjeli su plaintext;
- jedan storage incident postajao je authentication/integration kompromit (JWT signing secret = forge sesija; bind lozinka = domena; SMTP = phishing iz vlastite domene).

## 2. Odluka: envelope po vrijednosti, ključ iz postojećeg lanca

Tajna se šifruje **prije** nego dođe do `AppSetting`, u jednom sloju (`settings-secret-storage.ts`), i to AES-256-GCM-om sa slučajnim 96-bitnim IV po zapisu:

```
enc:v1:<iv b64>:<tag b64>:<ciphertext b64>
```

| odluka | zašto |
| --- | --- |
| prefiks `enc:v1:` u samoj vrijednosti | red je samoopisiv; ne treba nova kolona, migracija ni backfill da bi se znalo šta je šifrovano |
| GCM, ne CBC | autentifikacija je dio zahtjeva: pogrešan ključ mora **pasti**, a ne vratiti smeće koje izgleda kao lozinka |
| string, ne JSON objekat | `AppSetting.value` je `Json`; string čuva tip za sve postojeće čitaoce i čini `SELECT value` čitljivim u runbooku |
| ključ po vrijednosti, ne po koloni | rotacija je po redu; nema „re-enkriptuj cijelu tabelu da bi promijenio jednu tajnu" |
| bez KMS/secret managera | deployment ne dobija novu obavezu; interfejs (`readSettingsSecretKey`) je mjesto gdje se KMS kasnije uključuje bez izmjene storage sloja |

### Lanac ključeva

| red | izvor | kada se koristi |
| --- | --- | --- |
| 1 | `SETTINGS_ENCRYPTION_KEY` (32 bajta base64, ili `base64:<bytes>` da se pinuju izvedeni bajti) | preporučeno; nezavisna rotacija od MFA |
| 2 | HKDF-SHA256(`MFA_ENCRYPTION_KEY`, label `service-desk:settings-secret:v1`) | instalacije koje već imaju MFA; production **uvijek** ima ovaj ključ (`validateRuntimeEnvironment` odbija boot bez njega) |
| 3 | `SETTINGS_ENCRYPTION_KEY_PREVIOUS` | samo za čitanje tokom rotacije |
| 4 | development konstanta (`NODE_ENV !== 'production'`) | testovi i lokalni rad; nikad u produkciji |

Red 2 je ono što ovaj paket čini **deploy-safe**: postojeća instalacija počinje šifrovati prvim upisom bez ijedne nove environment varijable, a `SETTINGS_ENCRYPTION_KEY` se uvodi kad operator želi odvojiti rotaciju postavki od MFA rotacije.

### Granice čitanja i pisanja

- **write** (`persistSettingValue`, `upsertInstallSetting`): validirana vrijednost se šifruje; prazna tajna ostaje prazna (nema informacije, a „isključeno" mora ostati razlikovno od „nema ključa").
- **read** (`SettingsService.resolveValue` → `readStoredSettingValue`): envelope se otvara, plaintext ide dalje u validaciju, change-log diff i interne loadere. *(W3.94: snapshot grana je ovaj ugovor kršila — v. [480](480-w394-ba-settings-12-snapshot-secret-read.md).)* Legacy plaintext red se **čita nepromijenjen** — upgrade ne traži downtime, a sljedeći upis ili `reencrypt-settings --apply` ga pretvara.
- **lista postavki** (`listSettingsRegistry`) tajne ne dekriptuje uopšte: `value: "[REDACTED]"`, `isSet: true`.
- **bez ključa**: upis tajne **pada** (`SettingsSecretKeyMissingError`), nikad tihi plaintext fallback; čitanje legacy reda i dalje radi, pa se polupodeśena instalacija može podići i popraviti.
- **neotvoriv envelope**: greška, ne `undefined`. Prazna vrijednost bi izgledala kao „tajna nije postavljena" i tiho isključila integraciju.

### Signali

`settings-secret-metrics.ts` broji `decrypts`/`failures` u procesu; nula je očekivana vrijednost, a svaki `failures` znači da red ne otvara nijedan konfigurisani ključ (nepokrenut backfill ili pogrešan ključ u okruženju) — uz to svako takvo čitanje već pada pozivaocu. Trajni, cross-instance pregled je CLI (`OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets status`), a rotacija se upisuje u audit kao `security.settings_secrets.reencrypted`.

## 3. Rotacija i backfill

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets reencrypt-settings  # dry-run
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets reencrypt-settings \
  --apply --reason "approved secret-key rotation" --operator admin@example.invalid \
  --confirm "secrets@staging:<target-fingerprint>"
```

The apply invocation:

1. čita redove sa `isSecret = true` u stranicama (200);
2. preskače envelope koji se otvara **trenutnim** ključem (`already_current`), pa `updatedAt` ostaje dokaz da je operator mijenjao vrijednost;
3. plaintext red i envelope sa starog ključa pretvara u novi (`to_reencrypt` / `reencrypted`);
4. upisuje compare-and-set na `updatedAt` — ako je neko u međuvremenu sačuvao postavku, red se **ne** pregazi, nego se broji kao `concurrent_skip` (komanda tada vraća 1 i traži ponovni prolaz);
5. neotvorive redove ispisuje kao `unreadable` (nikad ne briše i ne prepisuje).

Redoslijed u runbooku (`ops/runbook/rotacija-tajni.md` §C2): stari ključ u `_PREVIOUS`, novi u `SETTINGS_ENCRYPTION_KEY`, redeploy, dry-run, `--apply`, provjera, uklanjanje `_PREVIOUS`.

## 4. Migracija

**Nema.** `AppSetting` već ima `value Json` i `isSecret Boolean`; envelope je string unutar postojeće kolone, a `updatedAt` postoji od prve šeme. Deploy ne traži novu migraciju — za razliku od `W3.22`, ovdje nema šta da se primijeni prije podizanja verzije.

## 5. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit (cipher) | `settings-secret-cipher.spec.ts` (13) | roundtrip (prazno, unicode), svjež IV, tamper odbijen, tuđi ključ odbijen, format, lanac ključeva (eksplicitni > MFA > dev), production bez ključa = `null`, pinned `base64:`, kratak ključ ignorisan, `needsSettingsSecretRekey` |
| unit (storage) | `settings-secret-storage.spec.ts` (8) | šifrovanje/otvaranje, ne-tajne netaknute, prazna tajna, legacy plaintext + rekey flag, tuđi ključ uz `_PREVIOUS`, servis: red je ciphertext a `getSecretForInternalUse` daje plaintext, `[REDACTED]` u listi, upis pada bez ključa, brojači dekripcije |
| unit (rotacija) | `settings-secret-reencrypt.spec.ts` (6) | legacy + stari ključ → novi, trenutni netaknut, dry-run bez upisa, `unreadable`, `concurrent_skip`, paginacija, rad bez ključa |
| integracija (PostgreSQL) | `settings-secret-storage.integration.spec.ts` | `SELECT value FROM app_setting` vraća **samo** `enc:v1:…`; legacy plaintext se konvertuje rotacijom i ostaje čitljiv kroz servis |
| postojeći specovi | `settings.change-log`, `install-smtp`, `install-login-provider`, `install-settings-section`, `install-complete`, `persist-install-completion` | tvrdnje su podignute sa „red je plaintext" na „red je ciphertext, a vrijednost se otvara ključem" |

## 6. Šta ostaje otvoreno

- `BA-settings-02` (cluster-atomic konfiguracija), `-03` (write skew), `-04` (`readOnly` metadata), `-06` (`[REDACTED]` kao stvarna vrijednost), `-07` (request ID u change logu), `-09` (revision/ETag), `-10` (centralne size granice), `-11` (realtime allowlist).
- Vanjski secret manager (KMS/Vault) nije uveden: lanac ključeva je mjesto gdje se dodaje, bez izmjene storage sloja; ključ u environmentu je i dalje u deployment tajnama i mora se čuvati zajedno s backupima.
- Backupski scenario: dump je bezopasan bez ključa, ali **restore zahtijeva isti ključ** — to je dio runbooka (§C2, korak 7), ne aplikacije.
