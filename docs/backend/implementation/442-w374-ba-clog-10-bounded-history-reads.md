# W3.74 — `BA-clog-10`: čitanje historije je stranica, ne „sve"

**Datum:** 2026-12-22
**Nalaz:** [`BA-clog-10`](../audits/43-change-log.md#11-read-api-helper) (list helper bez pagination/limita/date/scope/authorization može učitati cijelu historiju, P2)
**Veze:** [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (lenjivac particije `createdAt,id` je isti red po kojem se straniči), [`W3.70`](437-w370-ba-clog-06-json-pointer-paths.md) (JSON Pointer — ovaj paket je otkrio da read path nije bio migriran), `BA-clog-11` (validacija perzistiranog JSON-a ostaje otvorena)
**Migracija:** **nema.** Paket mijenja samo read put i jedan API ugovor.

## 1. Defekt

`listChangeLogPage` je postojao sa `take` i cursorom, ali:

- **`listChangeLogs`** — drugi helper bez ikakvog limita, korišten za ticket history: učita **svaki** red tiketa sa actor join-om i punim JSON diffom, pa filtrira u memoriji;
- helper nije provjeravao ništa: `take` je mogao biti `0`, `100000` ili `NaN`, datumski opseg nije postojao, a `reason` filter nije bio dio upita (filtriralo se poslije, u aplikaciji);
- upit koji ne imenuje **ni jedan** subjekt nije bio razlučiv od „daj mi sve" — routing ga koristi legitimno (admin), ali helper to nije znao pa nije mogao ni odbiti zaboravljeni poziv.

Posljedica je bila da cijena zahtjeva raste sa starošću tiketa: dostupnosni rizik za sve, ne samo za onog ko otvori stari tiket.

## 2. Šta je sada ugovor

### 2.1 Upit mora imenovati opseg

| način | značenje |
| --- | --- |
| `entityId` | historija jednog subjekta |
| `entityIds` | historija skupa subjekata (prazna lista = ništa, ne „sve") |
| `scopePairs` | historija koju je pozivalac dobio po OU/servisu (routing, SLA) |
| `authorizedDomainRead: true` | pozivalac **tvrdi** da je autorizovao čitanje preko subjekata (admin lista routing historije) |

Zadnja stavka nije pogodnost: routing change log stvarno prikazuje historiju svih pravila administratoru, a autorizacija se dešava u servisu (`ensureReadAccess` + neograničen scope koji se razrješava u `null`). Zato je sada rečenica koju je neko morao napisati, a ne posljedica zaboravljenog argumenta. Odbijen upit baca `CHANGE_LOG_LIST_SCOPE_REQUIRED` **prije** ijednog SQL-a.

### 2.2 Stranica ima granice

- `take` mora biti cijeli broj `1..200` (`changeLogListLimits.maximumTake`); `0`, negativan, razlomljen, `NaN` i `201` bacaju `CHANGE_LOG_LIST_TAKE_INVALID`.
- Helper traži `take + 1` red i vraća `hasMore`, pa klijent ne mora nagađati.
- Redoslijed je `createdAt desc, id desc`, a cursor je `(createdAt, id)` — dva reda u istoj milisekundi ne mogu preskočiti ni ponoviti red na granici stranice (`W3.72` je isti par učinio jedinstvenim pri upisu).

### 2.3 Filter je u SQL-u

- `reasons` → `reason IN (...)`;
- `occurredAtOrAfter` / `occurredAtOrBefore` → `createdAt` opseg, jedna ili obje strane; obrnuti opseg baca `CHANGE_LOG_LIST_RANGE_INVALID`;
- `total` broji **isti** filter koji stranica koristi, pa „postoji još starijih" nije procjena.

### 2.4 Ticket history: ograničena stranica koja to priznaje

`/tickets/:id/history` je jedini potrošač koji je čitao bez granice. Sada:

- jedan upit sa `reasons: ['update']` i `take: 200`, pa ne-edit redovi nikad ne izlaze iz baze;
- odgovor je `{ items, truncated }`; `truncated` znači „postoje starije izmjene koje ovaj odgovor ne sadrži";
- panel ispod liste prikazuje kratku napomenu (`tickets.activity.historyTruncated`, bs + en) umjesto da prikaže prozor kao cijelu historiju.

Frontend mijenja oblik odgovora na jednom mjestu (`tickets-context-api` → `use-ticket-context` → `TicketActivityList`); polje je aditivno za sve ostale view-ove.

### 2.5 Usput pronađen i popravljen read-path defekt

Pišući ovaj paket, test nad stvarnim oblikom reda pokazao je da **ticket history od `W3.70` ne prikazuje ništa**: `fieldByPath` je imao ključeve `status`, `priority`, … a `W3.70` je putanju pretvorio u RFC 6901 pointer (`/status`). Svaka izmjena napisana poslije `W3.70` padala je na `fieldByPath[change.path] === undefined` i bila tiho izbačena. Popravka prima **oba** zapisa (pointer i stari dot-zapis, jer stari redovi su historija kao i svaki drugi) i pokrivena je testom sa oba oblika.

## 3. Šta ovaj paket NE tvrdi

1. **Read-time redakcija po gledaocu nije uvedena.** W3.20 redaktuje **prije upisa**, pa u redu nema tajne koju bi read path mogao ponovo otkriti; druga redakcija na čitanju bi bila drugo mjesto koje može da se raziđe sa prvim. Zadržano kao svjesna odluka.
2. **Autorizacija nije u helperu.** Modul nema controller; `authorization` ostaje u domenima (ticket access, routing/SLA read access) — ono što je helper sada dobio je da **ne može** biti pozvan „preko svega" bez izričite tvrdnje pozivaoca.
3. **Validacija perzistiranog JSON-a** (`diff` cast bez schema provjere) ostaje `BA-clog-11`.
4. **Ticket history nema „load more" dugme.** Stranica je 200 najnovijih izmjena i to je eksplicitno rečeno; cursor pagination je u helperu i može se povezati na endpoint kad UI to zatraži.

## 4. Površina

- **`list-change-logs.ts`**: `ChangeLogListQuery` (opseg, `reasons`, datum, `authorizedDomainRead`, `take`, cursor), `assertChangeLogListQuery` (čista, testabilna), `listChangeLogPage`; **uklonjen** `listChangeLogs`.
- **`change-log.constants.ts`**: `changeLogListLimits` + tri nove šifre greške.
- **Tickets**: `load-ticket-history.ts` (bounded page, SQL filter, `truncated`, pointer/dot putanje), `TicketHistoryResponse`, kontroler/servis bez promjene ruta.
- **Routing**: `listChanges` prosljeđuje `authorizedDomainRead` samo kad je scope `null` (neograničen gledalac); `listRuleChanges` je i dalje vezan za `entityId`.
- **Frontend**: `TicketHistoryResponse`, `historyTruncated` u kontekstu, napomena u `TicketActivityList`, dvije i18n poruke.

## 5. Dokaz

- **`list-change-logs.query.spec.ts` (17):** opseg obavezan (i `authorizedDomainRead` kao izričita alternativa), prazne liste su „ništa" a ne „sve", `take` granice (0, −1, 1.5, 201, NaN), `take+1` i `hasMore`, deterministički redoslijed, cursor tie-break, `reason` i datum u SQL-u (i u `total` upitu), obrnut opseg.
- **`list-change-logs.spec.ts` (5):** read model aktera (W3.73) kroz novi potpis.
- **`load-ticket-history.spec.ts` (9):** jedna ograničena stranica, `reason` u SQL-u, redoslijed, `truncated`, zamrznuto ime aktera, `FORBIDDEN` prije čitanja, izbačeni redovi bez dozvoljenog polja, pointer + dot putanje.
- **`ticket-activity-list.spec.tsx` (3):** napomena o odsječenoj historiji — samo za staff i samo kad je `truncated`.
- **`use-ticket-context.spec.tsx` (+1):** hook prenosi `truncated`.
- **Routing specovi** (`routing.change-log`, `routing-list-pagination`) prolaze sa novim ugovorom.
- **Lokalno:** backend **1137 suita / 7669 testova** (7181 prošlo); frontend **491 fajl / 1998 testova**; `nest build`, `tsc -b`, eslint (obje strane), `i18n:check`, docs guard zeleni.

## 6. Ograničenja

1. `total` je `count(*)` po istom filteru; na ogromnoj historiji to je i dalje posao — ali ograničen indeksom i bez učitavanja redova. Ako postane problem, sljedeći korak je `count` samo na zahtjev.
2. `authorizedDomainRead` je tvrdnja pozivaoca; helper je ne može provjeriti. To je i poenta (modul nema autorizacijski kontekst), ali znači da novi poziv sa tim flagom traži review, ne samo test.
3. Ticket history prikazuje 200 najnovijih izmjena; starije su dostupne kroz helper i budući UI, ne kroz ovaj odgovor.
