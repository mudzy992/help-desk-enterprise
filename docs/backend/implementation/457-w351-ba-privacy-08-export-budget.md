# W3.51 — `BA-privacy-08`: izvoz ima budžet, i piše ga u arhivi

**Datum:** 2027-01-15
**Nalaz:** [`BA-privacy-08`](../audits/11-privacy.md#ba-privacy-08--export-build-nema-ukupni-rowbytememory-budget) (export build nema ukupni row/byte/memory budget, P2)
**Veze:** [`W3.49`](455-w349-ba-privacy-06-export-download-delivery.md) (isti niz, šta je izvoz dokazao), [`W3.48`](454-w348-ba-privacy-05-deletion-manifest.md) (manifest kao dokaz; isti obrazac „nešto je ostalo, i to se vidi“)
**Migracija:** **152** — `20280115120000_w351_export_truncation` (aditivna: `PrivacyExport.truncated`; primjenjuje je korisnik sa `npx prisma migrate deploy`).

## 1. Defekt

Izvoz je imao **jedan** limit — veličinu priloga. Sve ostalo se čitalo bez granice:

- `ticketTimeLog`, `ticketMessageMention`, `userSession`, `notification`, `onCallRotationMember`, `onCallOverride`, `onCallSwapRequest`, `announcementAcknowledgement`, `announcementDismissal`, `problem`, `problemEvent`, `changeRequest`, `changeApproval`, `changeEvent`, `ticketAttachment` — `findMany` bez `take`, bez stranica;
- kategorije koje su se **jesu** straničile skupljale su se u nizove i držale do kraja gradnje, pa se isti podaci u memoriji drže dva-tri puta (objekti → JSON string → kompresovani ulaz);
- nije postojao ukupni broj zapisa, ukupna veličina teksta ni vremenski limit.

Osoba sa dugom istorijom mogla je, dakle, tražiti od worker-a proizvoljno mnogo memorije, a da nijedan limit to ne zaustavi. Najgore od svega: **izvoz koji je „uspio“ nije rekao da mu nešto nedostaje** — jer nije ni znao da je nešto preskočio.

## 2. Rješenje: jedan budžet, keyset stranice, manifest

**`ExportBudget` (`privacy/export/export-budget.ts`).** Mala, čista klasa koja prima `{ maxRows, maxBytes, maxDurationMs }` i tačan broj bajtova koje red zauzima u arhivi (`Buffer.byteLength(JSON.stringify(row))`). `admit(category, bytes)` vraća `true/false`; kad vrati `false`, razlog je zapisan **jednom** za cijelu gradnju (`row_budget`, `byte_budget`, `time_budget`) i svaka dalja kategorija se odbija iz istog razloga — nema izmišljanja razloga unazad. Klasa razlikuje:

- **truncation** — kategorija je počela (`included > 0`) i prekinuta je;
- **not built** — kategorija nije ni čitana (`included = 0`), jer je budžet već bio potrošen.

**Builder.** Svaka kategorija ide kroz jedan `collect(category, load, map)`:

- **keyset paginacija** `id > cursor`, `take: 1000` (isto pravilo koje modul već dokumentuje u §5.2), za **sve** kategorije — i one koje su prije čitane u komadu;
- svaki red se **prije** dodavanja mjeri i pita budžet; prvi `false` prekida kategoriju (i petlju stranica), pa se dalje ne čita;
- kad je budžet potrošen, sljedeća kategorija se ne upituje uopšte (`budget.exhausted` → `skip`);
- nakon što arhiva dobije tekst kategorije, njen niz se **prazni** (`rows.length = 0`), pa živ objekat-graf ne stoji do kraja gradnje;
- vrijeme se provjerava i po redu i po stranici, i prije priloga: istekao budžet znači „ostatak nije ni pročitan“, ne „pokušaj pa pad“.

**Manifest (`manifest.json`, format `helpdesk-privacy-export/2`).** Uvijek postoji, i u kompletnom i u skraćenom izvozu:

```json
{
  "format": "helpdesk-privacy-export/2",
  "limits": { "maxRows": 50000, "maxBytes": 52428800, "maxDurationMs": 600000 },
  "totals": { "rows": 50123, "contentBytes": 18273645, "elapsedMs": 41233 },
  "attachments": {
    "included": 12,
    "skipped": 3,
    "bytes": 918273,
    "limitBytes": 524288000
  },
  "truncated": true,
  "truncatedCategories": [
    { "category": "audit", "included": 49120, "reason": "row_budget" }
  ],
  "notBuiltCategories": [{ "category": "sessions", "reason": "row_budget" }]
}
```

**README** dobija odjeljak `PAŽNJA: ovaj izvoz je SKRAĆEN` / `NOTICE: this export is TRUNCATED`, sa po-kategorijom spiskom i razlogom na oba jezika, i uputom da se izvoz zatraži u dijelovima. Subjekt tako ne dobija tiho nepotpun paket.

**Vidljivost za operatora.** `PrivacyExport.truncated` (migracija **152**) + `ExportView.truncated` + bedž „skraćen izvoz“ u tabeli (uz tooltip koji upućuje na `manifest.json`) + `privacy_export_truncated` u logu workera sa brojem redova/bajtova i imenima kategorija. Izvoz ostaje `READY` i preuzimljiv — skraćen, ali ne pokvaren.

**Postavke (bez migracije, `AppSetting`).** Tri nove privatne postavke, sa labelama i pomoći na bs/en:

| ključ                                    | zadano | raspon         |
| ---------------------------------------- | ------ | -------------- |
| `private.privacy.export.maxRows`         | 50 000 | 1000–2 000 000 |
| `private.privacy.export.maxContentMb`    | 50     | 5–2000         |
| `private.privacy.export.maxBuildMinutes` | 10     | 1–120          |

Prilozi zadržavaju svoj, odvojen limit (`maxAttachmentMb`, zadano 500) — on mjeri bajte sadržaja, ne zapise, i ostaje jedini limit koji se tiče binarnih fajlova.

## 3. Dokaz

**Unit — `export-budget.spec.ts` 6:** row limit i `included` u trenutku prekida; byte limit dok redova još ima; „not built“ vs „truncated“ (kategorija koja je stala na granici stranice **nije** proglašena skraćenom, kategorija prekinuta usred stranice **jeste**); vrijeme kao vlastiti razlog; jedan razlog za cijelu gradnju.

**Unit — `export-builder-budget.spec.ts` 5** (lažni Prisma koji poštuje `id > cursor`, bez baze):

| test                                | garancija                                                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| kompletan izvoz                     | `truncated: false`, manifest sa limitima i zbirovima, README bez upozorenja                                            |
| **200 000** audit redova, budžet 60 | admitovano ≤ 60, pročitan **jedan** page (1000 redova), svi fajlovi su validan JSON, manifest i README imenuju `audit` |
| mali broj velikih redova            | `byte_budget`, `contentBytes` ≤ limit i u zbirovima i u manifestu                                                      |
| vrijeme                             | `time_budget`; kategorije poslije prekida **nisu upitane** (`auditLog.findMany` ≤ 1 poziv)                             |
| prilozi                             | 1500 redova → 2 stranice, limit 60 B → 10 uključenih, 1490 prijavljeno kao preskočeno                                  |

**Integracija — `export.integration.spec.ts` +1** nad pravim PostgreSQL-om: izvoz izgrađen sa `maxRows: 2` je `READY` i `truncated: true`, `ExportView` to vraća, preuzeti ZIP sadrži `manifest.json` sa `truncated: true` i nepraznim spiskom kategorija, a README sadrži `SKRAĆEN`.

**Frontend:** `PrivacyExport.truncated` u `privacy-api.ts`, bedž u tabeli izvoza, `privacy.exports.truncated` / `.truncatedHint` i tri nove postavke u `settings.registry.keys`/`help` (bs/en); `i18n:check` zelen.

## 4. Deploy i ponašanje

- Migracija **152** je aditivna (`ADD COLUMN ... DEFAULT false`); postojeći izvozi ostaju „potpuni“, što i jeste istina — njihov limit je bio samo za priloge.
- Zadani budžet (50 000 zapisa / 50 MB / 10 min po izvozu) je iznad tipičnog subjekta i daleko ispod memorije workera. Administrator ga mijenja u **Administracija → Privatnost**.
- Kad limit padne, izvoz se **ne** obara: skraćen je, označen i preuzimljiv, a `manifest.json` i README kažu šta nedostaje. Operator koji želi potpun paket podiže limit ili izvoz dijeli po periodu.
- Prilozi nisu dio `contentBytes`; njihov limit ostaje `maxAttachmentMb`.

## 5. Verifikacija

```
node scripts/prisma-offline.mjs generate
npx jest src/modules/privacy src/modules/settings --maxWorkers=1
npx eslint src/modules/privacy/export src/modules/settings/...
npx nest build
npm run db:validate && npm run db:migration-policy:check   # 152 migracije
cd frontend && npx tsc -b && npx vitest run src/components/privacy src/lib/privacy && npm run i18n:check
```

Integracijski dio se lokalno preskače bez `PRIVACY_IT_DATABASE_URL`; dokaz daje CI integracioni job nad migriranom bazom.
