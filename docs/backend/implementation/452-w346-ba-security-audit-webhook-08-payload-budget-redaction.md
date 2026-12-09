# W3.46 — `BA-security-audit-webhook-08`: šta smije izaći iz sistema

**Datum:** 2027-01-10
**Nalaz:** [`BA-security-audit-webhook-08`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-08--batch-nema-bytedepth-budget-niti-outbound-redaction-schema) (batch nema byte/depth budget niti outbound redaction schema, P2)
**Veze:** [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md) (karantina u koju odbijeni event ide), `W3.26` (producer-side `auditActionSchemaRegistry` koji ovaj paket čita, ne duplira), [`W3.45`](451-w345-ba-security-audit-webhook-07-key-entropy-rotation.md) (epoch ključa — isti tick, isti budžet)
**Migracija:** **ne** — odbijeni event koristi postojeću `SecurityAuditWebhookDeadLetter` (W3.22) kao raspon od jednog reda.

## 1. Defekt

Izvoz je imao **jednu** granicu — 100 redova — i nijedan ugovor o sadržaju:

1. `AuditLog.metadata` je `Json`, a producer-side registar provjerava samo top-level ključeve **pri upisu**. Izvoz je kolonu čitao i serijalizovao **nepromijenjenu**, pa je red zapisan starijom verzijom koda, migracijom ili bugom mogao odnijeti token, tijelo e-maila ili megabajt ugniježđenih objekata u SIEM;
2. nije postojao **byte/depth budžet**: preveliki event je ili bloatovao svaki retry (5 s timeout, 100 redova) ili pukao u serijalizaciji **unutar ticka** — a to je zastoj toka, ne vidljiv loš event;
3. nije postojao **redaction schema**: tajna zapisana u audit lanac greškom izlazila je iz sistema, i to tiho — niko nije mogao reći ni da je izašla.

## 2. Rješenje: ugovor na izlazu, vidljiv odbijeni event

### 2.1 Četiri pravila (`security-audit-webhook.payload.ts`)

Modul je čist (bez Prisma, bez HTTP-a), pa je svako pravilo test:

| pravilo | šta se dešava | zašto |
|---|---|---|
| **schema** | akcija koje nema u `auditActionSchemaRegistry` se **odbija** (`PAYLOAD_SCHEMA_UNKNOWN`) | producer-side registar je već odbija pri upisu; ovo je zadnja brana, a ne pretpostavka |
| **allowlist** | top-level `metadata` ključ koji akcija ne dozvoljava se **odbacuje** (broji se) | greška producenta ne smije proširiti izvoznu površinu |
| **redaction** | vrijednost pod ključem koji *liči* na tajnu (`password`, `secret`, `token`, `apiKey`, `authorization`, `cookie`, `credential`, `privateKey`, `otp`, `sessionId`, `csrf`) postaje `[REDACTED]` na **svakoj** dubini, i kad je ključ dozvoljen | zadnja linija koja sprječava da kredencijal napusti zgradu i kad je greškom zapisan u lanac |
| **budžet** | event > **8 KiB** (`PAYLOAD_TOO_LARGE`), dubina > **4** (`PAYLOAD_TOO_DEEP`), ciklus ili ne-JSON vrijednost (`PAYLOAD_UNSERIALIZABLE`) → **odbijen**; tijelo batcha se zatvara prije **512 KiB** | veličina i dubina su napadačka površina i trošak retryja; batch se dijeli, ne povećava |

Dubina i redakcija su jedan prolaz: objekt dublji od budžeta se odbija **prije** serijalizacije, a sve tajne do kojih se stiglo su već redaktovane. Nizovi zadržavaju oblik (element se zamjenjuje placeholderom, ne briše), `Date` postaje ISO string, a instanca klase se odbija — jer bi serijalizacija ili pukla usred ticka ili dala `{}` i sakrila da je nešto strano ušlo.

### 2.2 Batch je prefiks, odbijanje je jedno ime

`prepareAuditWebhookBatch(rows)` vraća **najduži prefiks** redova koji staju u jedno potpisano tijelo, plus prvi red koji ne smije izaći. Delivery zato nikad ne preskače red u sredini:

1. prefiks se pošalje → kursor stane **iza** posljednjeg poslanog reda;
2. sljedeća iteracija vidi odbijeni red na čelu → upiše **karantinu od jednog reda** (`reason = PAYLOAD_REJECTED`, `lastErrorCode = PAYLOAD_*`, `firstEventId = lastEventId = id`) i pomjeri kursor preko njega;
3. tok ide dalje — `droppedTotal + 1`, `quarantinedTotal + 1`, ali **`failedTotal` se ne dira**: loš payload nije kvar dostave, pa ne smije praviti streak koji poslije 24 h vodi u `GIVE_UP` karantinu cijelog raspona.

Raspon koji **ovaj** tick napiše ne replaya isti tick (inače bi iza odbijenog reda našao ništa i terminalno markirao `EXPIRED` raspon koji je upravo napravio).

Karantina je replayabilna: kad se uzrok popravi (npr. akcija se registruje), raspon se ponovo šalje kroz **isti** ugovor. Raspon koji ugovor i dalje odbija **ne** dobija status `REPLAYED` — ostaje `PENDING` sa `replayAttempts`, i replay nastavlja sa sljedećim rasponom, pa jedan zatrovani raspon ne blokira red iza sebe.

### 2.3 Šta se loguje

- `security_audit_webhook_payload_redacted keys=N dropped=M` — jednom po batchu, bez vrijednosti i bez ključeva;
- `security_audit_webhook_payload_rejected id=<audit row id> code=PAYLOAD_*` — ime eventa je jedini identifikator koji operator treba da nađe red u karantini.

Tijelo, tajna i URL se ne loguju (isto pravilo kao W3.21).

## 3. Dokaz

| test | šta dokazuje |
|---|---|
| `security-audit-webhook.payload.spec.ts` **15** | allowlist odbacuje i broji; redakcija na dubini, u nizovima i ugniježđenim objektima; `Date` → ISO; `null` metadata ostaje event; nepoznata akcija / prevelik / predubok / cikličan / ne-JSON sadržaj se odbijaju svojim kodom; batch je prefiks, imenuje prvi odbijeni red, dijeli se prije 512 KiB, zbraja brojače |
| `quarantines a row the contract refuses and keeps exporting around it` | jedan POST za red prije i jedan za red poslije odbijenog, karantina `row0002..row0002` sa `PAYLOAD_SCHEMA_UNKNOWN`, raspon ostaje `PENDING` (tick ga ne replaya), `droppedTotal`/`quarantinedTotal` +1, kursor iza poslanih redova |
| `redacts a secret-looking value and still sends the event` | `[REDACTED]` u tijelu, tajne nema, log `payload_redacted`, event ipak isporučen |
| `splits the body before the byte budget instead of posting one huge batch` | 90 velikih evenata → više POST-ova, nijedno tijelo iznad 512 KiB, `sentTotal` = 90 |
| `quarantines the refused row by id, and exports the rows around it` (PostgreSQL) | red karantina ima `reason`, `code`, `fromId = toId = id`; zdravi red je poslan; odbijeni id nije u tijelu |
| `redacts a secret before it leaves, and still delivers the event` (PostgreSQL) | tijelo sadrži `[REDACTED]`, ne sadrži tajnu; **u audit lancu red je netaknut** — redakcija je izvozna, ne upisna |

Modul: **150 testova prolazi** (`npx jest src/modules/security-audit-webhook`; 164 ukupno), 14 integracionih se lokalno preskače a u CI-ju idu nad pravom bazom.

## 4. Šta ovaj paket ne tvrdi

Ne mijenja producer-side registar i ne uvodi novu šemu u lanac — `auditActionSchemaRegistry` ostaje jedini izvor dozvoljenih ključeva, a ovaj modul ga **čita**. Ne skraćuje stringove i ne mijenja potpis (HMAC ostaje nad tačnim tijelom). Ne uvodi nove brojače u stanje: odbijeni eventi se vide kroz `quarantinedTotal`/`droppedTotal` i kroz redove karantine, pa nema migracije.
