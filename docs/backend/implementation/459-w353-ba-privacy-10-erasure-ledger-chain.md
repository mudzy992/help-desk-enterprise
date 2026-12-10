# W3.53 — `BA-privacy-10`: ledger koji se može provjeriti, ili ga nema smisla imati

**Datum:** 2027-01-17
**Nalaz:** [`BA-privacy-10`](../audits/11-privacy.md#ba-privacy-10--erasure-ledger-nije-autentičan-ni-crashconcurrency-safe) (erasure ledger nije autentičan ni crash/concurrency-safe, P2)
**Veze:** [`W3.13`](410-w313-ba-privacy-02-erasure-step-manifest.md) (fazni manifest koji sada nosi i ledger), [`W3.52`](458-w352-ba-privacy-09-request-outbox.md) (isti princip: zapis prije posla)
**Migracija:** **nema** — ledger je fajl na uploads volumenu, ne tabela.

## 1. Defekt

`privacy-ledger/erasures.jsonl` je bio jedini zapis o izvršenoj anonimizaciji koji preživi restore baze. Bio je i najslabija karika:

- **nije bio autentičan** — obične JSON linije, bez HMAC-a, bez hash chaina. Ko može pisati u taj fajl, može i dodati anonimizaciju koja se nikad nije dogodila (ili urediti pseudonim postojeće);
- **nije bio crash-safe** — `appendFile` bez `fsync`-a; prekinut upis ostavlja liniju bez novog reda koju čitač broji kao „invalid“, ali nastavak rada piše *preko* nje i pravi spoj dvije linije;
- **nije bio concurrency-safe** — dva workera koja završe anonimizaciju u istom trenutku pišu u isti fajl bez ikakve koordinacije;
- **neuspjeh upisa se samo logovao** (`privacy_ledger_append_failed`), pa je baza mogla reći `COMPLETED` za anonimizaciju koje u ledgeru nema — upravo u scenariju zbog kojeg ledger postoji.

## 2. Rješenje

### 2.1 Autentifikovani lanac (`v: 2`)

Svaka linija sada nosi `seq`, `prev` i `mac`:

```json
{"v":2,"seq":7,"prev":"<mac prethodne linije>","erasureId":"...","userId":"...","pseudonym":"…","tombstones":["…"],"deleteOwnAttachments":false,"requestedByUserId":"…","completedAt":"…","mac":"<hmac-sha256>"}
```

`mac = HMAC-SHA256(key, JSON(fiksni redoslijed: v, seq, prev, sva polja))`, a `prev` prve linije je `0…0`. Ključ je `PRIVACY_LEDGER_KEY` ako je postavljen, inače se izvodi iz `MFA_ENCRYPTION_KEY` (`kdfLabels.privacyLedger`) — isti obrazac kao tombstone ključ, pa nijedna instalacija ne ostaje bez ključa dok god ima MFA ključ. Kada nema nijednog, ledger radi u **legacy** modu i svaki čitač to vidi (`authenticated: false`, `ledger_warning=…` u CLI-ju) — nikad se ne pretvara da je provjeren.

`verify()` vraća `{ entries, legacy, invalidLines, authenticated, broken, head }`, gdje `broken` imenuje **prvu** pokvarenu liniju i razlog: `mac` (sadržaj izmijenjen), `link` (`prev` ne odgovara), `sequence` (redni broj preskočen), `invalid` (linija koja se ne može parsirati). Provjera je cijela — nije „provjeri zadnju liniju i vjeruj ostalima“.

**Legacy `v: 1` linije** ostaju čitljive: prva `v: 2` linija se lanča na SHA-256 zadnje legacy linije, pa brisanje starog repa pomjera anchor i prijava je `link` na prvoj autentifikovanoj liniji.

### 2.2 Atomic append, `fsync`, lock

`append()` radi u ovom redu, pod ekskluzivnim lockom:

1. `<file>.lock` se otvara sa `wx` (0600) i u njega se upiše `pid:timestamp`; lock stariji od 30 s se preuzima (writer je mrtav), a čekanje na tuđi lock ima rok od 5 s i tada baca `ErasureLedgerLockedError` (saga → `PARTIAL` → retry);
2. cijeli fajl se pročita i **verifikuje**; ako je lanac pokvaren, upis se odbija (`ErasureLedgerBrokenError`) — nikad se ne nastavlja pokvaren lanac;
3. ako `erasureId` već postoji, ne piše se ništa (`{ appended: false, reason: 'duplicate' }`) — retry sage i ponovna isporuka posla ne prave duplikat;
4. linija se piše **jednim** `appendFile` pozivom, pa `fh.sync()` (fsync); ako je fajl nov, fsync-uje se i direktorij;
5. lock se briše u `finally`.

Torni rep više nije „tiha“ šteta: `verify()` ga prijavi kao `invalid`, a `append()` odbija da nastavi dok ga operator ne pogleda.

### 2.3 Upis je faza, ne kurtoazija

`appendLedger` u `AnonymizationService` više ne guta grešku: loguje `privacy_ledger_append_failed … retry=maintenance` i **baca** je. Zato:

- erasure završava kao **`PARTIAL`** sa `stepsOwed: 'ledger'` (fazni manifest iz W3.13 to već ume);
- `maintain()` ponavlja upis (uz postojeći `erasureStepMaxAttempts` kap), a ponovni upis je idempotentan;
- `COMPLETED` sada zaista znači „i baza i off-database zapis“;
- duplikat na retry se loguje kao `privacy_ledger_already_present`, ne kao greška.

### 2.4 Replay provjerava lanac

`privacy-replay` prije bilo čega poziva `verify()` i ispisuje:

```
ledger_integrity=mac-sha256 legacy=0 head=7:3f9a1c2b7d4e broken=no
```

Pokvaren lanac zaustavlja `--apply` sa izlazom **3** (`ledger_refused seq=… reason=… pass --allow-broken-ledger to replay anyway`). Bez ključa CLI ispiše `ledger_warning=no MAC key configured … entries cannot be verified`. Operater koji baš želi može forsirati — ali nikad slučajno.

## 3. Dokaz

**`erasure-ledger.spec.ts` — 11 testova:**

| test | garancija |
|---|---|
| lanac | `seq` 1..n, `prev` = prethodni `mac`, MAC se ručno preračunava i pogađa |
| izmijenjena linija | `broken = {seq: 2, reason: 'mac'}` i `append` odbija (`ErasureLedgerBrokenError`) |
| uklonjena / preuređena linija | `link` odnosno prekid redoslijeda; lanac se ne nastavlja |
| torni rep | `invalidLines = 1`, `broken = {seq: null, reason: 'invalid'}`, upis odbijen |
| duplikat | drugo upisivanje istog `erasureId` vraća `duplicate` i ne mijenja fajl |
| **konkurentnost** | 20 paralelnih upisa kroz **dvije** instance → lanac validan, 20 jedinstvenih zapisa (lock radi) |
| mrtav writer | lock stariji od 30 s se preuzima, upis prolazi |
| legacy rep | anchor na SHA-256 zadnje `v:1` linije; brisanje repa → `link` |
| bez ključa | upis prolazi kao `v:1`, `authenticated: false`, fajl nema `mac` |
| `readLedgerKey` | eksplicitni ključ ima prednost, derivacija iz MFA ključa je deterministična, prekratak ključ = nema ključa |

**Integracija (pravi PostgreSQL, CI):** „a failed ledger append leaves PARTIAL, and the retry appends once“ — prvi `execute()` padne na upisu, erasure je `PARTIAL` sa `stepsOwed: 'ledger'` i fazom `ledger: FAILED`; `maintain()` ga dovrši, a lanac na disku ima **točno jedan** zapis te anonimizacije i `broken: null`.

**Ostalo:** `processing-record.spec` (legacy format) ažuriran da eksplicitno traži `null` ključ; `privacy` + `cli` suite **336 prošlo / 56 preskočeno**.

## 4. Deploy i ponašanje

- **Bez migracije.** Postojeći `v: 1` redovi ostaju; prvi novi upis ih lanča na sebe.
- `PRIVACY_LEDGER_KEY` je **opcion** (`base64:` oblik radi kao i za ostale tajne ključeve). Bez njega se ključ izvodi iz `MFA_ENCRYPTION_KEY`, pa je lanac aktivan „odmah“. Ako se ključ kasnije rotira bez pinovanja, stari zapisi postaju neverifikovani (`mac` se ne može preračunati) — zato `.env.example` kaže: pinuj ga ako ledger mora nadživjeti rotaciju.
- Novi način rada mijenja **ishod** jedne greške: anonimizacija kojoj ledger ne uspije ostaje `PARTIAL` dok se upis ne ponovi. To je namjerno — `COMPLETED` bez off-database zapisa je upravo ono što je nalaz i kritikovao. Kap pokušaja sprječava da pokvaren disk vrti worker zauvijek.
- Na pokvaren lanac sistem **ne piše** i replay ga **ne izvršava** bez izričitog `--allow-broken-ledger`; popravka je operatorska (vrati fajl iz backupa, ili obnovi iz baze sa `--export-ledger` na čist fajl).

## 5. Verifikacija

```
npx jest src/modules/privacy src/cli --maxWorkers=1     # 336 passed, 56 skipped
npx eslint src/modules/privacy src/cli
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run test:integration-harness
```

Integracijski dokaz (PARTIAL → retry → jedan zapis u lancu) ide u CI job `Backend PostgreSQL + Redis integration`.
