# W3.45 — `BA-security-audit-webhook-07`: ključ koji se zna i rotacija koja se ne osjeti

**Datum:** 2027-01-09
**Nalaz:** [`BA-security-audit-webhook-07`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-07--secret-nema-minimalnu-entropyrotation-epoch-politiku) (secret nema minimalnu entropy/rotation epoch politiku, P2)
**Veze:** [`W3.21`](418-w321-ba-security-audit-webhook-03-egress-policy.md) (poster i zaglavlja koja se potpisuju), [`W3.43`](449-w343-ba-security-audit-webhook-05-state-lease.md) (red stanja koji sada nosi epoch), [`W3.44`](450-w344-ba-security-audit-webhook-06-visible-tick-failures.md) (streak neuspjeha u koji rotacija nije smjela ući)
**Migracija:** **da** — `20280109120000_w345_webhook_key_epoch` (tri aditivne kolone na `SecurityAuditWebhookState`).

## 1. Defekt

Tajna izvoza je bila „postavljena ili nije“ i ništa više:

1. **nema entropy politike** — `change-me`, `12345678901234567890123456789012` i trideset i drugo `a` prolazili su kao ispravna tajna. HMAC-SHA256 nad JSON tijelom je poznat plaintext, pa se kratka tajna pogađa offline iz jednog presretnutog batcha;
2. **nema identiteta ključa** — nijedan zahtjev nije rekao kojim je ključem potpisan. Prijemnik je mogao držati dva ključa, ali nije imao kako izabrati pravi za dati batch;
3. **rotacija je bila slijepi skok** — stanje nije pamtila epoch, pa se nije moglo reći kada je ključ promijenjen, koliko puta, ni da li je prethodni još aktivan. Prvi tick poslije rotacije ulazio je u streak neuspjeha koji poslije 24 h završava karantinom (W3.22), iako nijedan događaj nije izgubljen.

## 2. Rješenje

### 2.1 Politika koja je mehanička

`security-audit-webhook.key.ts`:

| pravilo | zašto |
|---|---|
| ≥ 32 znaka | 32 random bajta = 256 bita; poruka kaže i kako doći do takve vrijednosti |
| nije samo cifre | PIN nije tajna; poruka to kaže eksplicitno (provjera ide **prije** placeholder riječi, jer `123456…` je oboje) |
| nema placeholder riječi (`changeme`, `secret`, `password`, `example`, `webhook`, `123456`…) | najčešći način da tajna „postoji“ a ne postoji |
| ≥ 12 različitih znakova | hvata `aaaa…` i dvoslovnu abecedu, a propušta svaki random zapis (base64url i hex) |

Politika je dio **definicije postavke** (`assertValue`), pa je odbija i admin forma i `setSettingValue` i instalacioni wizard — jedan ugovor na jednom mjestu; greška je `422` sa razlogom, a vrijednost se ne upisuje. `generateAuditWebhookSecret()` je „generated option“: 32 random bajta u base64url (43 znaka) i **uvijek** prolazi sopstvenu politiku.

Operater ne mora izmišljati tajnu:

```
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets webhook-secret            # secret=… key_id=…
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets webhook-secret --count 2  # par za rotaciju
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets webhook-secret --check "<secret>"
```

`--check` nikad ne ispisuje tajnu, samo `ok key_id=…` ili razlog zašto nije u redu.

### 2.2 Identitet ključa putuje uz batch

`auditWebhookKeyId(secret) = sha256(secret).hex.slice(0, 16)` — 16 hex znakova, deterministično. Poster ga šalje u zaglavlju `x-helpdesk-key-id` uz postojeće `x-helpdesk-timestamp` i `x-helpdesk-signature`.

Prijemnik ne treba ništa da konfiguriše: iz svakog ključa koji drži izračuna isti id i uzme onaj koji odgovara zaglavlju. Id je **otisak, ne tajna** — ne može se potpisati ni verificirati bez samog ključa, a u audit lanac i u zaglavlje odlazi baš zato što je bezopasan.

### 2.3 Epoch u redu stanja (migracija)

`SecurityAuditWebhookState` dobija tri aditivne kolone:

| kolona | značenje |
|---|---|
| `activeKeyId TEXT` | id ključa kojim je izvoz **posljednji put potpisao** batch |
| `keyRotatedAt TIMESTAMP(3)` | kada se to promijenilo |
| `keyRotationsTotal INTEGER NOT NULL DEFAULT 0` | koliko puta |

Tick upisuje rotaciju u **istoj** transakciji kao audit zapis `security.audit_webhook.key_rotated` (`entityType = security_key`, `entityId = keyId`):

```ts
updateMany({ where: { id, OR: [{ activeKeyId: null }, { activeKeyId: { not: keyId } }] }, … })
```

Uslov je idempotentnost: dva ticka koja vide isti novi ključ ne mogu dva puta inkrementirati brojač ni napisati dva audit reda. Metadata nosi `{ keyId, previousKeyId, rotatedAt, graceKeyPresent }` — **nikad tajnu**, ni njen prefiks, ni hash cijele tajne.

Upis se dešava **prije prvog POST-a** u ticku, i to tek kada batch zaista postoji:

- isključen izvoz ne potpisuje ništa, pa ne smije tvrditi „ovaj ključ je aktivan“;
- prazan red ne mijenja epoch — rotacija se evidentira prvim batchom koji je zaista potpisan novim ključem.

Kursor se pri rotaciji **ne dira**: backlog se potpisuje ključem koji je aktivan u trenutku slanja, pa rotacija ne može izgubiti ni duplirati red. To je i testirano.

### 2.4 Dual-key grace

Postavka `private.security.auditWebhook.secretPrevious` (nova, ista entropy politika, u istom `auditWebhook` dijelu instalacionog wizarda kao i glavna tajna) nosi **prethodni** ključ dok prijemnik još nije prešao na novi:

- ako endpoint odbije batch sa `401`/`403`, `postBatch` ponavlja **jednom** sa prethodnim ključem i loguje `security_audit_webhook_key_grace_used`;
- svaki drugi neuspjeh (`503`, timeout, TLS) se **ne** ponavlja prethodnim ključem — pogrešan ključ nije uzrok i ponavljanje bi samo udvostručilo egress;
- bez `secretPrevious` nema fallbacka: `401` je neuspjeh, kao i do sada.

Time rotacija prestaje biti outage: prijemnik može preći u bilo kojem trenutku unutar prozora, a izvoz ne ulazi u streak koji vodi u karantin.

### 2.5 Status i log

Status kartica dobija `key: { id, rotatedAt, rotations }` — `id: null` znači „izvoz još nije potpisao ništa“, ne „nije bilo rotacije“. Tick loguje `security_audit_webhook_key_rotated key_id=…`, nikad tajnu.

## 3. Dokaz

| test | šta dokazuje |
|---|---|
| `security-audit-webhook.key.spec.ts` **9** | id je stabilan i razlikuje tajne; generator uvijek prolazi politiku i nikad ne ponovi vrijednost; prekratka, placeholder, jednoznakovna, dvoslovna i cifrena tajna se odbijaju sa svojim razlogom |
| `secrets.webhook-secret.spec.ts` **4** | `webhook-secret` ispisuje tajnu + id, `--count 2` daje par, `--check` ne ispisuje tajnu, slaba tajna → exit 1 |
| `records the key it signs with, once` | prvi tick upisuje `activeKeyId`/`keyRotatedAt`/`keyRotationsTotal`; drugi sa istim ključem ne piše ništa |
| `records a rotation when the secret changes, with the id it replaced` | novi ključ → drugi zapis sa `previousKeyId` starog |
| `waits for the first signed batch before it claims a new key` | prazan red ne mijenja epoch |
| `does not record a rotation while the export is off` | isključen izvoz ne tvrdi ključ |
| `falls back to the previous key when the endpoint rejects the new one` | `401` → drugi POST sa `secretPrevious`, `sentTotal` raste, `failedTotal` ostaje 0, log `key_grace_used` |
| `does not fall back for a failure that is not about the key` | `503` → jedan POST, neuspjeh |
| `fails without a previous key instead of retrying the same secret` | `401` bez grace ključa → jedan POST, `failed` |
| `keeps the backlog when the key rotates: the cursor does not move` | rotacija + neuspjeh: kursor stoji, epoch se ipak evidentira |
| `refuses a weak export secret at the section …` | `saveSection` odbija slabu tajnu sa `422`, ništa se ne upisuje |
| `saves the grace key beside the secret …` | obje tajne idu kroz istu sekciju i obje su `enc:v1:` na repu |
| `writes the active key, its time and the counter, and audits it without the secret` (PostgreSQL) | red stanja ima id/vrijeme/brojač, audit red ima metapodatke, `JSON.stringify(audit)` **ne sadrži** tajnu |
| `records a rotation once, and keeps the cursor …` (PostgreSQL) | drugi tick sa istim ključem ne piše; novi ključ upisuje `previousKeyId` i `graceKeyPresent: true`, kursor nastavlja naprijed |
| `accepts two ticks racing on the same key without a duplicate rotation` (PostgreSQL) | dva paralelna ticka → jedan audit red, `keyRotationsTotal = 1` |

Modul: **132 testa prolaze** (`npx jest src/modules/security-audit-webhook`; 144 ukupno), 12 integracionih se lokalno preskače a u CI-ju idu nad pravom bazom. `nest build`, `db:migration-policy:check` (149) i `check-docs-content` zeleni.

## 4. Šta ovaj paket ne tvrdi

Ne uvodi automatsku rotaciju po rasporedu: epoch se **evidentira**, rotaciju pokreće operater (dvije postavke + grace prozor). Ne mijenja potpis tijela (HMAC ostaje isti) i ne dira byte/depth budget batcha — to je `-08`.
