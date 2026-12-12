# W3.88 — `BA-privacy-13`: obavještenje o privatnosti ima validator, ne petominutni prozor

**Datum:** 2026-10-29
**Nalaz:** [`BA-privacy-13`](../audits/11-privacy.md#ba-privacy-13--public-notice-cache-nema-eksplicitnu-invalidacijuversion) (Public notice cache nema eksplicitnu invalidaciju/version, P3)
**Veze:** [`W3.87`](473-w387-ba-privacy-12-processing-record-evidence.md) (isti princip: tvrdnja mora imati dokaz), [`W3.54`](460-w354-ba-privacy-11-listing-pagination.md) (javne površine)
**Migracija:** **nema** — paket mijenja samo odgovor javnog endpointa.

## 1. Defekt

Javni endpoint `GET /privacy/notice` vraćao je:

```text
Cache-Control: public, max-age=300
```

i ništa drugo — bez `ETag`, bez verzije, bez `publishedAt`. Posljedica:

- kontrolor **povuče ili ispravi** tekst, a posjetilac do **pet minuta** vidi stari;
- svaki keš na putu (browser, korporativni proxy, CDN) drži svoju kopiju, i **nijedan** ne može pitati „je li ovo još aktuelno";
- nema načina da se dokaže **koju** je verziju posjetilac dobio — ni u prijavi problema, ni u DPO zapisu.

Kraći `max-age` ne rješava problem: svaki fiksni broj je nagađanje o tuđim keševima.

## 2. Rješenje

### 2.1 Validator umjesto prozora

| zaglavlje | vrijednost | zašto |
| --- | --- | --- |
| `Cache-Control` | `public, max-age=0, must-revalidate` | keš **smije** zadržati odgovor, ali ga mora **provjeriti** prije svake ponovne upotrebe |
| `ETag` | `"pn-<16 hex>"` | digest **onoga što se zaista servira**; promjena teksta mijenja validator |
| `X-Privacy-Notice-Version` | istih 16 hex | operater i podrška vide koju verziju je posjetilac dobio, bez čitanja sadržaja |

`noticeVersion()` je `sha256(locale \0 draft|saved \0 fallback|own \0 markdown)` skraćen na 16 hex. Namjerno **nije** timestamp: „sačuvaj bez izmjene" ne smije invalidirati sve keševe bez razloga. `locale` je u digestu jer isti tekst pod drugom jezičkom oznakom je druga reprezentacija — inače bi hrvatski i engleski keš dijelili validator.

### 2.2 304 samo kad je kopija identična

`If-None-Match` se poredi po RFC obliku: lista razdvojena zarezima, opcionalni `W/` prefiks, `*`. Poklapanje → **304** sa **istim** zaglavljima (uključujući `ETag` i verziju), bez tijela. Nepoklapanje → 200 i novi sadržaj. Zato povlačenje teksta više nije „do pet minuta kasnije": sljedeći zahtjev nosi stari validator, sadržaj se promijenio, pa odgovor **mora** biti 200 sa novim tekstom.

`must-revalidate` + `max-age=0` je jedina politika koja ne pretpostavlja ništa o tuđim keševima; uz ETag cijena je jedan 304 umjesto tijela.

### 2.3 Šta paket ne dira

- Nema migracije, nema nove rute, nema promjene tijela odgovora (`locale`, `markdown`, `draft`, `fallbackLocale` ostaju isti).
- Nema „purge" poziva: uz `must-revalidate` nema šta da se čisti. Admin `PUT` i dalje piše iste dvije setting vrijednosti; promjena se vidi na sljedećem zahtjevu jer se validator računa iz serviranog teksta.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `privacy-notice.controller.spec.ts` (nov) | **9 testova** |
| `npx jest src/modules/privacy` | **301 prošlo / 0 palo** (52 skipped integracijska) |
| `tsc` / `lint` | 0 novih grešaka / 0 error |
| findings / Val 3 | **698 — 461 zatvoreno / 237 otvoreno**; Val 3 **81/86** |

Testovi tvrde ponašanje, ne zaglavlja po sebi:

1. **200** nosi `ETag` oblika `"pn-<16 hex>"`, `X-Privacy-Notice-Version` i `max-age=0, must-revalidate` — i eksplicitno **ne** sadrži `max-age=300`.
2. **304** kad klijent pošalje isti validator: bez tijela, ali sa **istim** zaglavljima (inače sljedeći hop izgubi verziju).
3. **Povlačenje se vidi odmah**: posjetilac drži validator starog teksta, tekst je zamijenjen → odgovor je **200 sa novim tekstom** i **drugim** ETag-om. Ovo je test koji bi pao da je ostao petominutni prozor.
4. **Ista baza teksta, drugi jezik** → stari validator ne važi (200, ne 304).
5. Ugašen modul → **404** i **nijedno** keš zaglavlje se ne postavlja.
6. Digest je stabilan za isti sadržaj, mijenja se sa tekstom/lokalom/draft/fallback statusom i **nije** numerički timestamp.
7. `If-None-Match` pokriva listu, `W/`, `*`, prazno i odsutno.
8. ETag je **jak** (bez `W/`), pa ga proxy tretira normalno.

## 4. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| version/ETag u odgovoru | §2.1 (ETag + `X-Privacy-Notice-Version`) |
| invalidacija ili kraći/revalidation policy | §2.1–2.2: `max-age=0, must-revalidate` + validator iz sadržaja; povlačenje vidljivo na sljedećem zahtjevu |
| pet minuta povučenog teksta više nije moguće | test 3 u §3 |
