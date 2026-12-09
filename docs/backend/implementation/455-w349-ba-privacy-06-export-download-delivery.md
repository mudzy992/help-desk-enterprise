# W3.49 — `BA-privacy-06`: preuzimanje je pokušaj, isporuka je čin

**Datum:** 2027-01-13
**Nalaz:** [`BA-privacy-06`](../audits/11-privacy.md#ba-privacy-06--export-download-se-auditira-prije-uspješne-isporuke) (export download se auditira prije uspješne isporuke, P2)
**Veze:** [`W3.48`](454-w348-ba-privacy-05-deletion-manifest.md) (isti niz, lifecycle izvoza), [`W3.15`](412-w315-ba-privacy-04-audit-redaction-epoch.md) (audit kao dokaz)
**Migracija:** **150** — `20280112120000_w349_export_download_delivery` (aditivna: `downloadAttempts`, `lastDownloadAt`, `lastDeliveredAt`; primjenjuje je korisnik sa `npx prisma migrate deploy`).

## 1. Defekt

`openDownload` je pisao `downloadCount + 1` i `privacy.export.downloaded` **prije** nego što je ijedan bajt otišao klijentu. Sve što se poslije toga moglo dogoditi — fajl nedostaje, `stat` prošao a čitanje padne, ciphertext je odsječen, klijent zatvori tab u prvoj milisekundi — izgledalo je u auditnom tragu kao **uspješna isporuka ličnih podataka**. Nalaz traži attempt + completed semantiku ili signed delivery token/stream completion signal, i test za corrupt/abort.

Posljedice su bile dvostruke:

- **lažni dokaz**: audit tvrdi da je subjekt dobio kopiju svojih podataka kad nije;
- **nevidljivi neuspjeh**: prekinuto ili pokvareno preuzimanje nije ostavljalo nikakav trag, pa se kvar nije mogao ni primijetiti ni dokazati.

## 2. Rješenje: tri događaja, tri brojača, jedan settlement

**Šema (migracija 150).** `PrivacyExport` dobija `downloadAttempts` (započeta preuzimanja), `lastDownloadAt` (zadnji pokušaj) i `lastDeliveredAt` (zadnja **isporuka**). `downloadCount` mijenja značenje: od sada broji samo isporuke koje su stigle do kraja streama. Postojeći redovi zadržavaju stare brojeve, a pokušaje počinju brojati od nule — aditivna promjena bez backfill-a.

**Događaji.**

| akcija | kada | metadata |
|---|---|---|
| `privacy.export.download_attempted` | prije prvog bajta (u istoj transakciji koja inkrementira `downloadAttempts` i `lastDownloadAt`) | `download` (redni broj pokušaja), `subjectUserId` |
| `privacy.export.downloaded` | kad potrošač stigne do `end` | `download` (redni broj isporuke), `bytes`, `durationMs`, `subjectUserId` |
| `privacy.export.download_failed` | `error` ili `close` bez `end`, ili fajl nedostaje | `download` (pokušaj), `bytes` (koliko je otišlo), `reason`, `subjectUserId` |

`reason` je zatvoren rječnik: `client_aborted`, `decrypt_failed`, `read_failed`, `file_missing`. Oba registra (schema + compatibility) su ažurirana, kao i `knownAuditActions` i prijevodi na frontendu — novi događaj bez labele ne prolazi.

**`trackExportDelivery` (`privacy/export/export-delivery.ts`).** Stream koji ide u HTTP odgovor je sada `Transform` koji broji **plaintext** bajte koji su stvarno otišli, i koji se settle-uje **tačno jednom**:

- `end` → `delivered: true` sa `bytes` i `durationMs`;
- `error` na izvoru ili na cipheru → `delivered: false`; klasifikacija: `export_*` poruke i GCM `unable to authenticate` = `decrypt_failed`, ostalo = `read_failed`;
- `close` bez `end` → `client_aborted` (klijent je otišao usred preuzimanja).

Settlement nikad ne baca u stream: ako audit upis padne, preuzimanje se dovršava, a `export_delivery_settle_failed` ostaje u logu. `whenSettled()` je obećanje koje se rješava kad je upis **durable** — poziva ga test, a kontroler ga ignoriše (download ne čeka audit).

**Servis.** `openDownload` prvo upiše pokušaj (durable prije prvog bajta), pa `stat`-om provjeri fajl (`file_missing` se bilježi kao neuspjeh i dalje baca `EXPORT_EXPIRED`), pa vrati `trackExportDelivery(...)`. `downloadCount`, `lastDeliveredAt` i `privacy.export.downloaded` pišu se isključivo iz settlement-a, u transakciji sa auditom — brojač i dokaz se ne mogu razići.

**Vidljivost.** `ExportView`/API nosi `downloadAttempts` i `lastDeliveredAt`, a tabela izvoza prikazuje isporuke i, kad ih je manje od pokušaja, diskretnu liniju `{{count}} pokušaja bez isporuke` — nesklad više nije skriven u brojaču.

## 3. Dokaz

**Unit** — `export-download.spec.ts` **5** (bez baze: pravi šifrovani `.hdx`, pravi cipher, pravi tracker, lažni prisma koji samo bilježi upise):

| test | garancija |
|---|---|
| isporuka | pokušaj zapisan **prije** prvog bajta, bajti stižu do potrošača, `download_attempted` → `downloaded` sa `bytes`, oba brojača 1 |
| fajl nedostaje | `EXPORT_EXPIRED` + `download_failed` (`file_missing`), `downloadCount 0` |
| prekinuto | `client_aborted`, `downloadCount 0` |
| odsječen ciphertext | `decrypt_failed`, `downloadCount 0` |
| tuđi zahtjev | `FORBIDDEN` **prije** ijednog audita i ijednog brojača |

Ovaj spec postoji zbog stvarnog kvara u ovom paketu: prva verzija `openDownload`-a je zaboravila `source.pipe(decrypt)`, pa stream nikad nije dobio nijedan bajt — a to je uhvatio tek integracioni job u CI-ju (tri testa po 120 s timeout) jer se integracioni specifikaciji lokalno preskaču. Sada isti kvar padne u `npm test` za milisekunde.

**Unit** — `export-delivery.spec.ts` **7**:

| test | garancija |
|---|---|
| `end` | `delivered: true`, `bytes` = 3, `reason: null`; tijelo stiže u cjelini |
| `error` | `read_failed`, potrošač dobija grešku, `bytes` = ono što je otišlo |
| cipher greška | `decrypt_failed` (`export_truncated`) |
| `destroy()` usred streama | `client_aborted`, nije isporuka |
| `end` + `close` | tačno jedan settlement |
| audit padne | preuzimanje se dovršava, `warn` u logu, `whenSettled()` se rješava |
| klasifikacija | cipher ≠ fajl greška |

**Integracija** — `export.integration.spec.ts` nad pravim PostgreSQL-om i pravim šifrovanim fajlom (**+4**, ukupno **11** u fajlu):

1. glavni download: **prije** konzumiranja streama `downloadAttempts 1`, `downloadCount 0`, jedan `download_attempted`, **nula** `downloaded`; poslije `end` → `downloadCount 1`, `lastDeliveredAt` postavljen, jedan `downloaded` sa `bytes`;
2. odsječen ciphertext (zadnjih 20 bajta) → stream puca, `downloadCount 0`, `download_failed` sa `decrypt_failed`, nijedan `downloaded`;
3. `stream.destroy()` prije čitanja → `client_aborted`, `downloadCount 0`;
4. obrisan fajl → `EXPORT_EXPIRED`, `download_failed` sa `file_missing`, `bytes 0`, `downloadCount 0`.

**Ostalo.** Frontend `tsc -b` čist, `vitest run` **2004** testa prošla (`admin-ops-i18n-coverage` uključuje nove labele), backend `jest src/modules/privacy src/modules/audit-log` **311/356**, `nest build` 0 grešaka, ESLint čist na izmijenjenim putanjama, `check-backend-findings`, `check-docs-content`, `check-backend-wiring` zeleni.

## 4. Šta ovaj paket ne tvrdi

Ne uvodi potpisani delivery token (jedna od dvije opcije iz nalaza) — izabran je stream completion signal jer ne mijenja HTTP ugovor i ne pravi novi secret. Ne mijenja politiku retencije izvoza (W3.48) i ne dira MFA potvrdu identiteta. Ne tvrdi da je `bytes` jednak veličini fajla na disku: to su **plaintext** bajti koje je klijent primio, i upravo zato su dokaz isporuke.
