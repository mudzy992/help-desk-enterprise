# W3.48 — `BA-privacy-05`: brisanje kroz store i bazu je jedan zapis, a ne dva pokušaja

**Datum:** 2027-01-12
**Nalaz:** [`BA-privacy-05`](../audits/11-privacy.md#ba-privacy-05--blobfilesystem-i-db-lifecycle-nisu-durable-koordinirani) (blob/filesystem i DB lifecycle nisu durable koordinirani, P2)
**Veze:** [`W3.14`](411-w314-ba-privacy-03-retention-lease.md) (retention lease), [`W3.15`](412-w315-ba-privacy-04-audit-redaction-epoch.md) (chain epoch), [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md) (karantina kao red, ne kao tišina)
**Migracija:** **ne** — paket koristi postojeću `StorageWriteIntent` tabelu (namespace + key), pa nema nove migracije.

## 1. Defekt

Isti posao — „obriši fajl i red koji na njega pokazuje“ — bio je napisan **četiri puta**, na četiri načina, i nijedan nije bio otporan na pad između koraka:

| mjesto | redoslijed | šta pad ostavlja |
|---|---|---|
| `export.service.ts` `maintain()` | `unlink(...).catch(() => undefined)` → `status: 'EXPIRED', storageKey: null` | fajl **ostaje** na disku, a red tvrdi da je obrisan — lažno „obrisano“ i tijelo izvoza koje više niko ne može naći |
| `anonymization-executor.ts` (prilozi) | `storage.remove()` → `ticketAttachment.delete()` | pad između → blob bez reda (nepronalaziv orphan) ili red bez bloba |
| `anonymization-executor.ts` (sirovi `.eml`) | `rawStore.remove()` → `rawStorageKey: null` | isto, samo u inbound domenu |
| `retention-executors.ts` (prilozi) | svi `remove()` → `deleteMany` + `attachmentsPurgedAt` | najbliži ispravnom, ali bez ikakvog durable zapisa: neuspjeh je samo brojač koji se ponavlja zauvijek, a uspjeh se ne može dokazati |

Nalaz traži deletion manifest/outbox, retry/quarantine i reconciliation tako da **svaki** DB/storage kvar konvergira, bez javno dostupnog orphana i bez lažnog „obrisano“. Traži i da se ne izmisli peti mehanizam: attachment reconciler (W2.x) je već radio tačno to nad `StorageWriteIntent`.

## 2. Rješenje: jedan manifest, jedan izvršilac, jedan redoslijed

**Zajednički pisac** — `src/common/storage-write/storage-deletion.ts`:

- `enqueueStorageDeletion(client, …)` piše `StorageWriteIntent` sa `namespace + key` kao idempotentnim ključem (`upsert`, `update: {}`), pa tick koji se izvrši dvaput **ne** zakazuje drugo brisanje;
- `storageDeletionState()` čita `pending | done | failed | absent` — stanje je pitanje, ne pretpostavka;
- `storageDeletionNamespaces` imenuje store-ove: `ticket.attachment.delete` (postojeći), `privacy.export.delete`, `privacy.inbound_raw.delete`. Isti id u dva store-a su dva brisanja.

**Redoslijed je svuda isti:** prvo se u **jednoj transakciji** upiše intent i promijeni red (ili obriše), pa tek onda fajl nestane — iz reconciler-a, pod lease-om. Time nestaјu oba lica istog problema: nema reda koji pokazuje na obrisan fajl, i nema fajla koji nijedan red ne pominje.

**Izvršilac** — `privacy/deletion/privacy-deletion-reconciler.service.ts` (worker modul, interval 5 s, lease 60 s, `FOR UPDATE SKIP LOCKED`, exponential backoff do sat vremena, terminal `FAILED` sa `lastError`):

- `privacy.export.delete`: `unlink` fajla; `ENOENT` je **uspjeh** (fajl je već otišao), `EACCES`/`EISDIR` je neuspjeh; red izvoza prelazi u `EXPIRED` + `storageKey: null` **samo** u istoj transakciji u kojoj intent postaje `READY`. Dakle „EXPIRED“ je izjava o disku, ne o namjeri.
- `privacy.inbound_raw.delete`: `InboundRawStore.remove`; red je `rawStorageKey` izgubio već u transakciji koja je intent upisala, pa fajl nije dostupan ni dok još postoji.
- `.part` fajl neuspjelog izvoza više nije „best effort“: ako `unlink` padne, dobija svoj intent (`part:<id>`) i reconciler ga čisti; uspješan `unlink` ostaje tih.

**Pozivaoci:**

- `PrivacyExportService.maintain()` više ne briše — zakazuje. Red ostaje `READY` (i dalje **blokiran** jer je `expiresAt` prošao: `assertDownloadable` odbija download, a `canDownload` sada poštuje i `expiresAt`, ne samo status), pa nema ni downloada ni laži.
- `retention-executors.ts` (kategorija `attachments`): `$transaction { intent po prilogu → deleteMany → attachmentsPurgedAt }`. Sve ili ništa po tiketu; neuspjeh cijelog tiketa je `failures` i ponavlja se, ali **nikad** djelimično „purged“.
- `anonymization-executor.ts`: prilozi i sirovi `.eml` idu kroz isti obrazac; executor više uopšte ne dobija store u konstruktoru (`AnonymizationExecutor(prisma)`), pa ga ni ne može zaobići. `INBOUND_RAW_STORE` sada koristi samo reconciler.
- `attachment-deletion-intent.ts` je prebačen na zajednički pisac — jedan definicija, tri korisnika.

**Karantina, ne tihi drop (pravilo iz W3.46):** iscrpljeni intent ostaje `FAILED` sa `lastError` i brojem pokušaja, loguje se `privacy_deletion_failed namespace=… key=… attempt=… terminal=…`, a red izvoza ostaje `READY` (nedostupan) — operator vidi nesklad umjesto da ga sistem sakrije.

## 3. Dokaz

**Unit matrica** — `privacy/deletion/privacy-deletion.spec.ts` **13**:

| test | garancija |
|---|---|
| idempotentan upis | dva poziva → isti `id`, jedan `create` |
| isti id u dva namespace-a | dva brisanja |
| `storageDeletionState` | `pending` / `done` / `failed` / `absent` |
| `privacyExportFilePath` | `../etc/passwd` i apsolutna putanja odbijeni |
| retention | intent + `deleteMany` + `attachmentsPurgedAt` u **jednoj** transakciji, `storage.remove` **nije** pozvan, `bytes` tačan |
| retention, pad transakcije | `failures 1`, `items 0`, nijedan red nije obrisan |
| export `maintain()` | zakazuje `privacy.export.delete`, **ne** mijenja status, ne dira disk |
| export bez `storageKey` | i dalje se zakazuje (`<id>.hdx`) |
| reconciler, uspjeh | fajl nestao → intent `READY`, red `EXPIRED` + `storageKey: null` |
| reconciler, `EISDIR` | intent `PENDING_PROMOTION` + backoff + `lastError`, red **ostaje** `READY` |
| reconciler, zadnji pokušaj | `FAILED` sa `lastError` (karantina), red `READY` |
| reconciler, `ENOENT` | tretira kao obrisano |
| reconciler, inbound raw | `remove` pozvan jednom, izvoz netaknut, `drain()` staje kad je red prazan |

**Integracija nad pravom bazom i pravim FS-om** — `privacy/deletion/privacy-deletion.integration.spec.ts` **5** (registrovan u `run-isolated-integration.mjs`):

1. retention: 2 priloga → redovi obrisani, `attachmentsPurgedAt` upisan, **fajlovi još tu**, dva `PENDING_PROMOTION` intenta; attachment reconciler ih tek onda uklanja;
2. izvoz: `maintain()` → intent + fajl tu + red `READY`; drugi tick **ne** pravi drugi intent; reconciler → fajl nema, red `EXPIRED`, intent `READY` sa `attempts 1`;
3. izvoz sa direktorijem na mjestu fajla: `maintain()` → `PENDING_PROMOTION` + `lastError`, red **ostaje** `READY`; kad operator ukloni prepreku, sljedeći pokušaj konvergira u `EXPIRED`;
4. dva reconciler-a na istom redu: `Promise.all` → tačno **jedan** `true`, `attempts 1`;
5. `maxAttempts 1` + prepreka → `FAILED` (karantina) i red **nije** `EXPIRED`.

Lokalno: `npx jest src/modules/privacy src/modules/tickets/attachments` **219 prošla** (40 integracionih se preskače bez `PRIVACY_IT_DATABASE_URL`).

## 4. Acceptance, stavka po stavka

- **Svaki DB/storage failure konvergira** — pad transakcije: ništa nije promijenjeno, ponavlja se; pad `unlink`-a: intent se ponavlja sa backoff-om; iscrpljeni pokušaji: `FAILED` red koji ostaje vidljiv.
- **Bez javno dostupnog orphana** — fajl se briše tek iza reda, a `.part` fajl iza neuspjelog izvoza više nije nevidljiv (dobija intent).
- **Bez lažnog „obrisano“** — `EXPIRED` i `storageKey: null` piše isključivo transakcija koja je intent pretvorila u `READY`, tj. poslije uspješnog `unlink`-a; `attachmentsPurgedAt` samo uz obrisane redove i zakazane blobove.

## 5. Šta ovaj paket ne tvrdi

Ne mijenja `StorageWriteIntent` šemu (nema migracije) i ne dira `ticket.attachment.delete` semantiku — samo njeno brisanje preko zajedničkog pisca. Ne rješava `BA-privacy-06` (audit prije isporuke), `-08` (budžet izvoza) ni `-09` (queue outbox); to su sljedeći paketi niza.
