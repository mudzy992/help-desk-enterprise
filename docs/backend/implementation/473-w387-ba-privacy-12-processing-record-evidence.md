# W3.87 — `BA-privacy-12`: evidencija obrade razlikuje deklarisano od provjerenog

**Datum:** 2026-10-29
**Nalaz:** [`BA-privacy-12`](../audits/11-privacy.md#ba-privacy-12--processing-record-sadrži-neattestirane-sigurnosne-tvrdnje) (Processing record sadrži neattestirane sigurnosne tvrdnje, P3)
**Veze:** [`W3.53`](459-w353-ba-privacy-10-erasure-ledger-chain.md) (erasure ledger koji sada služi kao dokaz ponovne primjene), [`W3.46`](452-w346-ba-security-audit-webhook-08-payload-budget-redaction.md) (ClamAV/ops probe), [`W3.85`](471-w385-ba-security-audit-webhook-10-reconciliation.md) (isti princip: `ok` nije dokaz)
**Migracija:** **nema** — paket ne dira šemu ni bazu; čita ono što instalacija već zna.

## 1. Defekt

Sekcija „Tehničke i organizacione mjere" u evidenciji obrade bila je **statički tekst**:

```text
Šifrovanje   TOTP tajne i paketi izvoza AES-256-GCM; prenos preko HTTPS/TLS
Prilozi      antivirusna provjera, provjera tipa i veličine
Kontinuitet  backup baze i plan oporavka (DR), ponovna primjena anonimizacija nakon povrata
```

Isti tekst izlazi na instalaciji bez TLS-a, bez skenera i bez ijednog restore testa. Za dokument koji kontrolor potpisuje to je pogrešan smjer: **deklarisana** i **provjerena** kontrola su dvije različite činjenice, a njihovo spajanje u jednu rečenicu čini slabiju od njih jednakom jačoj.

## 2. Rješenje

### 2.1 Četiri statusa, ne jedan

`processing-record-controls.ts` (čist modul, bez baze, skenera i TLS terminatora):

| status | značenje |
| --- | --- |
| `verified` | provjera je **sada** izvršena i prošla (živa proba, ovaj zahtjev) |
| `configured` | pročitano iz žive konfiguracije ili zajamčeno kodom — nije probano |
| `failed` | provjera je izvršena i **nije** prošla; evidencija to kaže umjesto da sakrije |
| `unverified` | aplikacija to ne može dokazati; dokaz mora priložiti čovjek |

Sedam kontrola (`access`, `authentication`, `mfa`, `encryption`, `audit`, `attachments`, `continuity`) — isti redoslijed kao redovi mjera, pa red bez kontrole ne može tiho nastati.

### 2.2 Šta se stvarno provjerava

| kontrola | izvor dokaza |
| --- | --- |
| `encryption` | **šema ovog zahtjeva**: `X-Forwarded-Proto` → TLS socket → framework `protocol`; `https` = `verified`, `http` = `failed` (ne „deklarisano"), ništa = `unverified`. AES-256-GCM dio ostaje `configured` (kod). |
| `attachments` | **živa proba ClamAV-a** (`pingClamav`, 2 s): konfigurisan + odgovorio = `verified`; konfigurisan + šuti = `failed`; nije konfigurisan = `unverified` |
| `continuity` | backup/DR = uvijek `unverified` (aplikacija ne prima signal; dokaz je izvještaj restore testa) **plus** erasure ledger: čitljiv i verifikovan = `verified`, slomljen = `failed`, nečitljiv = `unverified` |
| `access`, `authentication`, `audit` | `configured` — guardovi, hash lanac i SSO stvarno su u kodu; `mfa` je `unverified` kad TOTP nije obavezan |

### 2.3 Evidencija nosi dokaz i datum

- Svaki red mjere dobija treći red: `Dokaz (provjereno sada | iz konfiguracije | nije provjereno | provjera nije prošla): …`.
- Nova sekcija **„Provjereno u aplikaciji"**: naslov „Deklarisano nije isto što i provjereno", sažetak (`verified/configured/unverified/failed`), po kontrola status + dokaz + `lastVerifiedAt`, i **upozorenja** — po jedna linija za svaku `unverified`/`failed` kontrolu, sa imenom kontrole i traženim dokazom.
- `ProcessingRecord.verification` je i strukturno polje (ne samo tekst), pa UI/DPO može filtrirati bez parsiranja markdowna.
- `unverified` kontrola **nema** datum provjere (`null`) — datum uz nju bi bio izmišljen.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `npx jest src/modules/privacy` | **292 prošlo / 0 palo** (52 skipped integracijska) |
| novi `processing-record-controls.spec.ts` | **11 testova**: TLS `https`/`http`/nepoznato → `verified`/`failed`/`unverified`; ClamAV tri stanja; continuity = backup neprovjerljiv + ledger provjerljiv; **ništa opservabilno → 0 `verified`** (stara statička tvrdnja je nestala); datum samo uz provjereno; upozorenja lokalizovana; bez adrese/putanje/tajne; `readRequestScheme` prioritet headera; red mjera ↔ kontrola 1:1 |
| `processing-record.spec.ts` (postojeći) | prolazi nepromijenjen — bez `verification` zapis je isti, pa stari potrošači ne pucaju |
| `lint` / `wiring:check` | 0 error / 99 controllera, 641 ruta (nepromijenjeno) |
| findings / Val 3 | **698 — 460 zatvoreno / 238 otvoreno**; Val 3 **80/86** |

### 3.1 Zašto je test „ništa opservabilno → 0 verified" ključan

On je jedini koji bi pao da neko vrati statičku tvrdnju: sa ugašenim skenerom, nepoznatom šemom, nečitljivim ledgerom i TOTP-om koji nije obavezan, **nijedna** kontrola nije `verified`, a četiri su `unverified` sa upozorenjima. Stara verzija bi u tom stanju i dalje tvrdila TLS, antivirus i DR.

## 4. Kompatibilnost i ograničenja

- Nema migracije i nema promjene API rute (`GET /privacy/record`); tijelo dobija `verification` polje i treći red u mjerama.
- **Ne** tvrdi da je backup napravljen: `continuity` ostaje `unverified` dok čovjek ne priloži izvještaj — aplikacija takav signal nema i izmišljanje bi bilo isti defekt u drugom obliku.
- TLS je dokaz **o zahtjevu koji je tražio zapis**, ne o svakom putu do baze; to je i zapisano u tekstu dokaza.

## 5. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| razdvojiti deklarisane i verificirane kontrole | četiri statusa, `Dokaz` red u svakoj mjeri (§2.1, §2.3) |
| dodati provenance / last-verified | `lastVerifiedAt` po kontroli + sekcija sa sažetkom i datumom (§2.3) |
| upozorenja | `verification.warnings` — jedna linija po `unverified`/`failed` kontroli (§2.2, §3) |
