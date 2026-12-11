# W3.82 — `BA-clog-18`: tri činjenice o akteru, ne jedan `null`

**Datum:** 2026-10-29
**Nalaz:** [`BA-clog-18`](../audits/43-change-log.md#10-actor-lifecycle) (Unknown/system/deleted actor nisu eksplicitno različiti, P3)
**Veze:** [`W3.73`](441-w373-ba-clog-09-actor-snapshot.md) (snapshot aktera i `actorType`), [`W3.74`](442-w374-ba-clog-10-bounded-history-reads.md) (ticket history stranica), [`W3.75`](443-w375-ba-clog-11-versioned-diff-parser.md) (čitanje perzistiranog JSON-a)
**Migracija:** **nema** — nijedna kolona se ne mijenja, nijedan hash se ne preračunava.

## 1. Defekt

`W3.73` je riješio **upis**: red nosi `actorType` (`system`/`user`), `actorSubject` i `actorLabel` zamrznut u trenutku
promjene, a `describeChangeLogActor()` je na čitanju već razlikovao `system`, `user`, `unknown`, `deleted` i `erased`.
Posljedica je bila ta da je **čitanje** znalo više nego što su potrošači govorili.

Tri površine su padale na `null`:

| površina | šta je pisalo | šta je time tvrdilo |
| --- | --- | --- |
| ticket history → timeline | `actorName ?? "Sistem"` | obrisan korisnik i red star od snapshota prijavljeni su kao **sistem** |
| routing change log | `actorDisplayName ?? "Nepoznat akter"` | sistemski upis (scheduler) prijavljen je kao **nepoznat akter** |
| SLA change log | `actorDisplayName ?? "Nepoznat akter"` | isto |

`routing` i `sla` su od `W3.73` **već imali** `actorType`, `actorDeleted` i `actorLabelErased` u odgovoru — panel ih je
ignorisao. Ticket history ih nije ni dobijao: `load-ticket-history` je prosljeđivao samo `actorName`, pa frontend nije
imao iz čega da zaključi razliku. Zato je nalaz ostao otvoren: `W3.73` je popravio **zapis**, a ekran je i dalje
sažimao tri različite činjenice u jednu rečenicu.

To nije kozmetika. „Sistem je promijenio status" i „agent je promijenio status, a njegov račun je poslije obrisan" su
dvije različite tvrdnje o odgovornosti; prva je istinita za scheduler, druga za obrisani račun, a nijedna nije istinita
za red stariji od snapshota.

## 2. Rješenje

### 2.1 Backend: vrsta aktera ide sa redom

`TicketHistoryEntry` (`context.types.ts`) nosi četiri polja koja change-log stranica već vraća:

```ts
readonly actorType: 'system' | 'user' | 'unknown';
readonly actorSubject: string | null;
readonly actorDeleted: boolean;
readonly actorLabelErased: boolean;
```

`load-ticket-history.ts` ih prepisuje iz `ChangeLogListEntry` — **nema novog upita**, nema `join`-a i nema migracije:
stranica ih je već pročitala, a odgovor ih je do sada bacio. `actorName` ostaje (ime je ono što se prikazuje), ali više
nije jedini nosilac informacije o tome **koga** ime predstavlja.

### 2.2 Zašto `deleted` ostaje oznaka, a ne četvrta vrijednost `actorType`

Auditov tekst za `09/18` traži „explicit SYSTEM/USER/DELETED tip". Sažetak je namjerno **tri ose**, ne četiri
vrijednosti jedne:

```
actorType   ∈ { system, user, unknown }      // ko je upisao red — činjenica zapisa
actorDeleted = true                          // račun tog aktera više ne postoji — činjenica o računu
actorLabelErased = true                      // ime je uklonjeno po zahtjevu — činjenica o obradi podatka
```

Razlog je tehnički, ne stilski: `actorType` je dio hash envelope-a **v2** (`W3.73`), pa bi promjena njegovog rječnika
promijenila hash svakog novog reda i podijelila značenje postojeće kolone na „prije" i „poslije". `deleted` nije stanje
zapisa nego stanje računa: red je napisao **korisnik**, a `actorUserId` je `NULL` jer je FK `onDelete: SetNull` odradio
svoje — dok `actorSubject` i `actorLabel` još odgovaraju ko je to bio. Zapisati `deleted` u kolonu značilo bi tvrditi da
je red nastao kao „obrisani akter", što nije istina.

Zato je eksplicitnost premještena tamo gdje je nedostajala — u **read model i u rečenicu** — a ne u hash.

### 2.3 Frontend: jedna funkcija, tri rječnika

`frontend/src/lib/change-log/change-log-actor-label.ts` (nov) prevodi ta polja u tekst i to je jedino mjesto gdje se
odlučuje šta ekran kaže. Redoslijed provjera je dio ugovora:

| stanje reda | tekst (ključ) |
| --- | --- |
| `actorLabelErased` (ili ime je doslovno `[erased]`) | „Ime uklonjeno po zahtjevu" |
| `actorType === 'system'` | „Sistem" |
| `actorType === 'unknown'` + ime | „`{{name}}` (stariji zapis)" |
| `actorType === 'unknown'` bez imena | „Nepoznat akter (stariji zapis)" |
| `actorDeleted` + ime | „`{{name}}` (obrisan račun)" |
| `actorDeleted` bez imena | „Obrisan korisnik" |
| živ korisnik sa imenom | ime |
| `actorType === 'user'` bez imena | „Korisnik bez imena" |
| nema `actorType` (stariji keširani payload) | „Nepoznat akter (stariji zapis)" |

Zadnja dva reda su namjerna: prazno ime živog računa nije brisanje, a nedostatak `actorType` nije „sistem". Nijedan
fallback ne izmišlja aktera. Ključevi su parametar (`ChangeLogActorLabelKeys`) jer repozitorij drži i18n po domenu, pa
routing, SLA i ticket timeline imaju svoje tekstove — a logika je jedna i testirana jednom.

Pozivaoci:

- `routing-change-log-panel.tsx` i `sla-change-log-panel.tsx` — `changeLogActorLabel(entry, keys, t)` umjesto
  `actorDisplayName ?? ...`;
- `describe-ticket-activity.ts` — `describeHistoryActivity` mapira `actorName` u `actorDisplayName` i zove istu funkciju
  (timeline je jedini renderer tog teksta).

Sve novo je additive: nijedno polje nije uklonjeno, `actorName`/`actorDisplayName` ostaju.

## 3. Testovi

**Backend** — `load-ticket-history.spec.ts` **9 → 11**:

- „carries the three actor kinds instead of one nullable name" — tri reda (scheduler, obrisan račun, legacy) i tvrdnja da
  se razlikuju u `type`/`deleted`/`subject`/`name`;
- „marks an erased name as erased without losing the subject" — `[erased]` + `actorLabelErased` + `actorSubject`.

**Frontend** — dva nova spec fajla i jedan proširen:

- `change-log-actor-label.spec.ts` (nov) **9** testova: svako stanje iz tabele, prazno ime, `[erased]` marker, i
  odsutan `actorType` (da fallback ne postane „Sistem"). Testovi koriste **prave i18n ključeve**, pa padaju ako ključ
  nestane iz kataloga;
- `describe-ticket-activity.spec.ts` (nov) **6** testova: timeline za živog korisnika, sistema, obrisani račun, legacy
  red (sa i bez imena), uklonjeno ime — i tvrdnja da su četiri vrste aktera **četiri različita teksta**;
- `routing-change-log-panel.spec.tsx` **+1**: panel kaže vrstu aktera i ne koristi više „nepoznat akter" za sistem.

**Puni backend suite:** tri prolaza po putanji (`src/(common|cli|config|app|generated)`, `src/modules/[a-m]`,
`src/modules/[n-z]`), `--maxWorkers=1` — **62 / 440 / 663 suita prošlo** (388 / 2896 / 4233 testa), **0 padova**.

**Frontend:** **495 fajlova / 2033 testa** prošlo (prije paketa 493 / 2018).

## 4. Deploy i ponašanje

- **Bez migracije i bez re-hasha:** kolone, envelope i `hashVersion` su netaknuti; `actorType` u bazi i dalje ima
  `system`/`user`, a `deleted`/`erased` se izvode na čitanju.
- **Kompatibilnost unazad:** stariji klijent ne poznaje nova polja i ponaša se kao prije.
- **Kompatibilnost unaprijed:** stariji payload bez `actorType` prikazuje se kao „nepoznat akter (stariji zapis)", a ne
  kao „sistem" — jedina promjena koju korisnik može primijetiti u keširanom odgovoru je da tvrdnja postaje tačnija.
- **Vidljiva promjena:** ticket timeline za sistemske upise piše „Sistem" i dalje, ali za obrisane račune piše
  „`ime` (obrisan račun)"; routing/SLA panel za sistemski upis piše „Sistem" umjesto „Nepoznat akter".
- **Cijena:** nula novih upita; jedan poziv funkcije po redu u tri panela.

## 5. Svjesno van opsega

- **Forward history i javna aktivnost** (`ticket-forward-history-panel`, `load-ticket-public-activity`) ne čitaju change
  log nego `TicketForwardEvent`/sistemske događaje, koji **nemaju** actor snapshot — razlika bi tražila novu kolonu i
  migraciju, pa je to zaseban posao, ne ovaj nalaz.
- **Audit log kartica** (`admin-audit-log-card`) pripada `BA-audit-*` domenu i ima svoj read model.
- **`deleted` kao vrijednost `actorType`** — odbijeno svjesno (§2.2): tražilo bi re-hash envelope-a v2.

## 6. Verifikacija

```
npx jest src/modules/tickets/context/load-ticket-history.spec.ts --maxWorkers=1   # 11/11
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=4096 npx eslint src                             # 0 grešaka (13 pre-existing upozorenja)
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run db:migration-policy:check
node scripts/check-backend-findings.mjs && node scripts/check-docs-content.mjs
cd frontend && npx tsc -b && npx prettier --check . && npx eslint . && npm run i18n:check && npx vitest run
```

Rezultati ovog paketa: `tsc -b` čist (samo pre-existing `TS2835` šum u backend spec fajlovima), `eslint` **0 grešaka**
(13 upozorenja, sva pre-existing), `nest build` prolazi, `db:validate` OK, `db:migration-policy:check` (**152**
migracije, bez nove), `wiring:check` (**99** controllera / **641** ruta), `audit:traceability` **698/698**
(455 zatvoreno / 243 otvoreno), `check-docs-content` OK; frontend `tsc -b` čist, `prettier --check` OK, `eslint` 0,
`i18n:check` (9562 ključa, bs/en parity, 4782 statička `t()` ključa razriješena), `vitest` **495 / 2033**.
