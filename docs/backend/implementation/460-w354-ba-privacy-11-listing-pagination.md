# W3.54 — `BA-privacy-11`: registar koji ima kraj, i stranicu poslije njega

**Datum:** 2027-01-18
**Nalaz:** [`BA-privacy-11`](../audits/11-privacy.md#ba-privacy-11--registarlisting-površine-nemaju-potpunu-paginaciju) (registar/listing površine nemaju potpunu paginaciju, P2)
**Veze:** [`W3.12`](450-w312-ba-privacy-01-legal-hold-terms.md) (legal hold registar), [`W3.48`](454-w348-ba-privacy-05-deletion-manifest.md) (isti obrazac: stranica koja ne laže o onome što je pokazala)
**Migracija:** **nema** — sortni indeksi postoje, mijenja se ugovor liste, ne tabela.

## 1. Defekt

Svaka privacy lista imala je **fiksni `take`** i vraćala je goli niz:

| površina | stari limit | posljedica |
|---|---|---|
| `GET /privacy/requests` | 200 | 201. zahtjev nije dostupan kroz API, iako postoji u bazi |
| `GET /privacy/exports` | 200 | stari izvozi nedostupni |
| `GET /privacy/anonymization/erasures` | 200 | historija brisanja presječena bez traga |
| `GET /privacy/anonymization/candidates` | 200 | kandidat za anonimizaciju „ne postoji“ jer je 201. po redu |
| `GET /privacy/retention/runs` | 50 | run stariji od pedesetog se ne vidi — baš onaj koji je zapeo |
| `GET /privacy/legal-holds` | 500 **po tabeli** | spojena lista bez zajedničkog reda i bez ikakvog preklapanja |

Klijent nije imao načina da zna da je lista odsječena: nema `total`, nema `nextCursor`, nema
signal koliko posla još čeka. „Nema više zahtjeva“ i „ne prikazujem ti više od 200“ izgledali su
identično. Za registar po ZZLP-u čl. 14/17–24 to nije kozmetika — to je evidencija koja tvrdi da
je potpuna.

## 2. Rješenje

### 2.1 Jedan ugovor za sve površine (`privacy-page.ts`)

```ts
type PrivacyPage<T> = {
  items: readonly T[];
  total: number;          // redova koji odgovaraju filteru, bez cursora
  limit: number;          // stvarno primijenjen limit (nakon clamp-a)
  nextCursor: string | null; // null = ovo je zadnja stranica
  backlog?: number;       // posao koji čeka (otvoreni zahtjevi, queued runovi …)
};
```

`limit` je **default 50, maksimum 200**, i klampa se na servisu (`clampPrivacyLimit`) — DTO
validacija je prva linija (`@Min(1) @Max(200)`), ali servis ne vjeruje ni vlastitom kontroleru.

### 2.2 Keyset, ne offset

Cursor je `base64url({"k":"<ISO sortni ključ>","i":"<id>"})` — dakle **tuple po kojem se već
sortira**. Predikat je dva poređenja, umjesto `skip`:

```sql
(field < :k) OR (field = :k AND id < :i)      -- desc
(field > :k) OR (field = :k AND id > :i)      -- asc
```

Offset bi tiho ponovio ili preskočio red kad neko doda zahtjev dok operater čita; keyset to ne
može. `take: limit + 1` je dokaz da postoji sljedeća stranica — red preko limita se odbaci, a
njegov tuple postaje `nextCursor`. Zadnja stranica ima `nextCursor: null`, nikad prazan string.

Malformisan cursor **nije** „počni ispočetka“: `decodePrivacyCursor` baca
`PrivacyError(privacyErrorCodes.invalidInput, { field: 'cursor' })` → `400 INVALID_INPUT`. Cursor
koji se ne može parsirati znači da ga je klijent pokvario; vraćanje prve stranice bi izgledalo kao
uspjeh i zatvorilo krug.

### 2.3 Sortni ugovori (i zašto baš ti)

| površina | red | `backlog` |
|---|---|---|
| requests `open` | `dueAt asc, id asc` | otvoreni zahtjevi |
| requests `closed`/`all` | `receivedAt desc, id desc` | otvoreni zahtjevi |
| exports | `createdAt desc, id desc` | `QUEUED` + `RUNNING` |
| erasures | `createdAt desc, id desc` | `PENDING_APPROVAL`/`QUEUED`/`RUNNING`/`PARTIAL` |
| candidates | `updatedAt asc, id asc` | — |
| retention runs | `startedAt desc, id desc` | `QUEUED` + `RUNNING` |
| legal holds (ticket+user) | `heldAt desc, target asc, id desc` | — |

Dvije stvari su namjerne:

- **`open` se sortira po `dueAt`, ne po `effectiveDueAt`.** Produženje roka mijenja
  `effectiveDueAt`; da sortiramo po njemu, produženi zahtjev bi otišao na kraj liste — tačno tamo
  gdje se zaboravi. Red pokazuje `effectiveDueAt` (produženje je vidljivo), ali redoslijed drži
  rok koji je zakon postavio.
- **Cursor se računa iz *stored* ključa, ne iz view-a.** Zato `toPrivacyPage` dobija sirove redove
  i `cursorOf`, a `items` se mapiraju poslije. View nosi formatiranu vrijednost; cursor mora nositi
  onu po kojoj je baza sortirala.

### 2.4 Spojeni registar legal holdova

Holds žive u dvije tabele (`ticket.legalHoldAt`, `user.legalHoldAt`) i prikazuju se kao jedan
registar. Zajednički poredak je fiksiran (`heldAt desc`, `ticket` prije `user`, `id desc`), a
cursor nosi `<target>:<id>` — bez toga bi dva reda s istim `heldAt` mogla nestati između stranica.
Keyset predikat se gradi **po tabeli**: za `ticket` prolaze stariji redovi, ili isti instant (jer
`ticket` < `user`), ili isti instant i manji `id`; za `user` isto, ali instant prolazi samo ako je
cursor bio na `user` redu. Dovoljno je uzeti `limit + 1` iz svake tabele — unija prvih `limit + 1`
po tabeli sadrži uniju prvih `limit + 1` ukupno.

### 2.5 Filter i cursor se ne smiju spojiti `...`-om

`privacyCursorWhere` vraća vlastiti `OR` blok. Prva verzija je koristila
`{ ...baseWhere, ...cursor }` — i to je **tiho obrisalo filter** na površinama koje same koriste
`OR` (registar kandidata: „deaktiviran prije N dana, ili bez directory datuma i stariji od N dana“).
Umjesto `OR`-a ostao je samo cursor, pa bi stranica 2 kandidata vratila **sve** neaktivne
korisnike. Svi pozivi sada idu kroz `AND: [filter, privacyCursorWhere(...)]`, a spec to pinuje
(`keeps the filter intact: the cursor predicate is a separate AND term`).

### 2.6 API i UI

- `GET /privacy/{requests,exports,anonymization/candidates,anonymization/erasures,retention/runs,legal-holds}`
  primaju `cursor` i `limit`; exports i erasures i `status` filter.
  Zajednički DTO je `privacy/listing/privacy-page.dto.ts`.
- Frontend `privacy-api.ts` vraća `PrivacyPage<T>` za sve šest funkcija i gradi query string
  (`cursor`, `limit`, `category`).
- `PrivacyPageFooter` (u `privacy-shared.tsx`) prikazuje „Prikazano X od Y“ + „na čekanju: N“ i
  dugme **Učitaj još** koje dodaje sljedeću stranicu. Pet panela (`requests`, `exports`,
  `anonymization` ×2 liste, `retention`, `legal-holds`) čuva punu stranicu i appenda; reload
  (uključujući polling aktivnih poslova) se vraća na prvu stranicu, jer je to jedino stanje koje
  ne tvrdi da je svježe.

## 3. Dokaz

**`privacy/listing/privacy-page.spec.ts` — 11 testova:**

| test | garancija |
|---|---|
| round-trip | `encode`/`decode` vraća isti `{k, i}`, token je `base64url` |
| bez cursora | `undefined`/prazno = prva stranica; `privacyCursorWhere(..., null)` je `{}` |
| malformisan cursor (4 oblika) | `PrivacyError` sa kodom `INVALID_INPUT`, nikad prva stranica |
| clamp | `<1` → 1, `NaN` → default, `10 000` → 200, `12.9` → 12 |
| `limit + 1` | treći red se odbaci, `nextCursor` pokazuje na drugi |
| zadnja stranica | `nextCursor: null`, `backlog` odsutan kad ga površina nema |
| AND term | cursor predikat je odvojen od filtera (`AND.0.OR` preživi) |
| šetnja | 5 redova po 2 → `e,d,c,b,a` bez ponavljanja i bez preskakanja |

**`requests/data-subject-requests.spec.ts`:** +3 testa — stranica sa `total` i `backlog`, druga
stranica bez duplikata, malformisan cursor → `INVALID_INPUT{field:'cursor'}`, preveliki limit se
klampuje na 200. Postojeći test redoslijeda je preimenovan i sada pinuje novi ugovor: produženje
roka **ne** pomjera zahtjev na kraj liste.

**Integracija (pravi PostgreSQL, CI):** „legal holds page across both tables without repeating or
skipping a row“ — jedna blokada je na tiketu, druga na korisniku (dvije tabele, isti instant),
`limit: 1` prolazi kroz sve stranice: bez duplikata, oba reda dostupna, `heldAt` strogo opadajući,
malformisan cursor → `INVALID_INPUT`.

**Ostalo:** `privacy` + `cli` + `settings` + `database` suite **598 prošlo / 66 preskočeno**;
postojeći integracijski spekovi (`retention`, `anonymization`) ažurirani na `.items`; frontend
`vitest` **2006 prošlo** (492 fajla), `i18n:check` 9538 ključeva bs/en paritet.

## 4. Deploy i ponašanje

- **Bez migracije.** Sortiranja koriste postojeće kolone; `limit` je novi parametar, ne nova
  kolona.
- **Promjena oblika odgovora** za šest ruta: niz → `{items, total, limit, nextCursor, backlog?}`.
  Frontend je u istom paketu, ali svaki vanjski klijent (skripta, integracija) mora čitati
  `.items`. To je namjeran rez: tiho zadržati niz znači zadržati i problem.
- Stari `?status=` filter za exports/erasures je nov; bez njega se ponašanje ne mijenja.
- Novi redoslijed `open` liste (po `dueAt`) mijenja ono što operater vidi prvo. To je ispravka, ne
  regresija: produženi zahtjev ostaje među najhitnijima.
- `privacyLimits.candidatesListed` je uklonjen — limit sada dolazi iz zajedničkog ugovora, pa
  nema dvije istine o tome koliko je „sve“.

## 5. Verifikacija

```
npx jest src/modules/privacy src/cli src/modules/settings src/common/database --maxWorkers=1
npx jest src/modules/privacy/listing --maxWorkers=1        # 11/11
npx eslint src/modules/privacy src/cli
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run test:integration-harness && npm run db:migration-policy:check
cd frontend && npx tsc -b && npx eslint src/components/privacy src/services/privacy-api.ts
cd frontend && npm run i18n:check && npx vitest run src/components/privacy
```
