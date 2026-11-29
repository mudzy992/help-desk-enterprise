# W2.47 — `BA-users-09`: zapis o brisanju nosi pseudonim, ne identitet

**Datum:** 2026-12-07 · **Nalaz:** `BA-users-09` (P2, `users`) · **Status:** zatvoreno · **Veličina:** M

## 1. Nalaz

`user.deleted` je u `metadata.before` nosio `displayName` i `email`. Tvrdnja iz audita — „delete audit
trajno kopira e-mail“ — provjerena je prvo na stvarnom putu upisa, ne na izvornom kodu:

```text
metadata: { before: { displayName: "[PSEUDONYMIZED]", email: "[PSEUDONYMIZED]", isActive: true, … } }
```

Generički sanitizer (`audit-event-policy.ts`, `directIdentifierKey`) pretvara svaku vrijednost ispod ključa
`email`/`displayName` u `[PSEUDONYMIZED]`, pa **plaintext e-mail nije završavao u lancu**. Defekt je ipak
postojao, samo na drugoj adresi:

1. **Zapis je izgubio forenzičku vrijednost.** Dva obrisana računa izgledaju identično
   (`email: "[PSEUDONYMIZED]"`), pa se zapis ne može dovesti u vezu sa konkretnom osobom ni sa zahtjevom za
   brisanje. `entityId` nosi id koji više ne postoji u `User` tabeli.
2. **Identifikator je ipak predat sanitizeru.** `deleteUser` je gradio `before` sa imenom i e-mailom, a jedina
   odbrana bio je regex u politici audita. Svaka promjena allowliste ili regexa (npr. `before.email` pod
   drugačijim ključem, ili unos u gnijezdu koji regex ne pokriva) tiho bi upisala PII u append-only lanac čiji
   hash pokriva metadata — takav red se ne može prepisati, samo redigovati uz `audit.redacted`.
3. **Nije bilo retention/redaction ugovora ni veze sa privacy workflowom.** Metadata nije govorila pod kojom
   kategorijom se čuva ni kako se obrađuje pri erasure-u; `redactAuditForSubject` nije imao način da zapis o
   brisanju pronađe po subjektu, jer u njemu nije bilo ni e-maila ni ičega što ga zamjenjuje.

## 2. Korekcija

**Novi ugovor metapodataka** — `backend/src/modules/users/user-delete-audit.ts`:

```json
{
  "before":    { "isActive": true, "isLocalOnly": false, "organizationalUnitId": "ou-1" },
  "subject":   { "fingerprint": "<64 hex>", "scheme": "hmac-sha256:privacy-tombstone:v2" },
  "retention": {
    "category": "audit",
    "directIdentifiers": "excluded",
    "legalBasis": "zzlp-6-1-c-account-administration",
    "redaction": "privacy_erasure"
  }
}
```

- **`subject.fingerprint`** je `HMAC-SHA256(PRIVACY_TOMBSTONE_KEY, "email:<normalized>")` — isti izraz koji
  privacy modul već upisuje kao tombstone (`privacy/anonymization/tombstones.ts`). Zapisi o brisanju su zato
  pronalazivi iz zahtjeva za brisanje bez ijednog plaintext identifikatora. Rotacija ključa koristi postojeći
  `PRIVACY_TOMBSTONE_KEY_PREVIOUS` ugovor; `scheme` polje kaže kojim je oblikom zapis nastao.
- **`retention`** je ugovor u samom zapisu: kategorija `audit` (postojeći retention executor), eksplicitno
  „direktni identifikatori isključeni“, pravni osnov (ZZLP BiH čl. 6(1)(c), administracija računa) i oznaka da
  red pri erasure-u obrađuje privacy workflow.
- `deleteUser` više **ne čita `displayName`** (nema ga u `select`); `email` se čita isključivo kao ulaz u HMAC i
  nikad se ne predaje piscu audita.
- Allowlista akcije je verzionisana: `user.deleted` → **schema v2** (`['before', 'retention', 'subject']`,
  kompatibilnost `compatibility([user], 2)`). Stari redovi ostaju v1 sa `[PSEUDONYMIZED]` vrijednostima i
  čitaju se nepromijenjeno.
- **Veza sa privacy workflowom** — `redactAuditForSubject` prima `fingerprints` (tombstone HMAC-ove subjekta) i
  skenira `metadata::text LIKE ANY(...)`; red koji nosi fingerprint tretira se kao `directlyRelated` i dobija
  `redactedAt` čak i kad scrubber nema šta zamijeniti. `anonymization.service.ts` sada računa tombstone-ove
  **prije** redakcije audita i predaje ih. Za vrijednosti koje nisu hex fingerprint nema `LIKE` obrasca — prazna
  lista ne pravi `LIKE %%`.

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `user-delete-audit.spec.ts` | **6** — nema identifikatora u metapodacima, fingerprint = `HMAC(key, "email:<lower>")`, stabilan po osobi, različit po ključu, retention ugovor, fallback bez ključa (`sha256:user-id`), prolaz kroz `prepareAuditEntry` (v2 allowlista) |
| `delete-user.spec.ts` | **14** — novi testovi: perzistirani red (dvostruki pisac izvršava stvarnu politiku) nema `agent@example.com`, `Agent One` ni `[PSEUDONYMIZED]`; sa postavljenim `PRIVACY_TOMBSTONE_KEY` fingerprint je tačno HMAC tombstone |
| `audit-redaction.fingerprint.spec.ts` | **3** — fingerprint ulazi u `LIKE ANY`, ne-hex vrijednosti se odbacuju, red samo sa fingerprintom (aktor i entity su druga osoba) dobija `redactedAt` i `audit.redacted` u lancu |
| `audit-action-schema-registry.spec.ts`, `audit-action-compatibility-registry.spec.ts` | verzija 2 eksplicitno navedena u `bumpedSchemaVersions` |
| `users` + `privacy` + `audit-log` | **80 suite / 397 testova** prolazi, 42 preskočena (integracioni bez baze) |
| `nest build`, ESLint | čisto |

Napomena o domenu dokaza: `anonymization.integration.spec.ts` (CI, Postgres) pokriva novi `fingerprints`
parametar; lokalno je preskočen jer nema baze. Oblik metapodataka i politika audita provjereni su kroz stvarni
pisac (`createAuditWriterDouble`), pa unit sloj ne može proći sa nevažećim ključem.

## 4. Granica

- `user.created` i `user.updated` još nose `displayName`/`email` u metadata (`after`/`before`), gdje ih sanitizer
  maskira. To nije ovaj nalaz (živi račun, potreban operativni trag) — ali kad `BA-users-09` model pseudonima
  bude primijenjen šire, isti `deletedSubjectFingerprint` je polazna tačka.
- Redakcija po fingerprintu zavisi od tombstone ključa; bez `MFA_ENCRYPTION_KEY` aplikacija ne boota
  (`validate-runtime-environment`), pa je `sha256:user-id` fallback prisutan samo u testovima.
