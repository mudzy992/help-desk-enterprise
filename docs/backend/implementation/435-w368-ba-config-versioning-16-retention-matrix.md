# W3.68 — `BA-config-versioning-16`: matrica čuvanja za snimak, replike i `importMeta`

**Datum:** 2026-12-20
**Nalaz:** [`BA-config-versioning-16`](../audits/30-config-versioning.md#10-audit-privacy-i-retention) (privatni snapshot se duplicira u `ConfigVersion`/change-log/`importMeta` bez retention matrice, P2)
**Veze:** [`W3.67`](434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md) (otisak i budžet snimka — retention ga **preračunava**), [`W7.87`](309-w787-knowledge-base-14-privacy-retention.md) (uzor za „skelet ostaje, sadržaj odlazi"), [`W7.74`](295-w774-changes-17-privacy-replication-coverage.md) (replike u `ChangeLog`-u)

## 1. Defekt: sadržaj je imao tri kopije i nijedan rok

`ConfigVersion` je bio jedini kontrol-plane zapis bez ijednog roka čuvanja. Jedna izmjena konfiguracije ostavljala je **tri** kopije istog sadržaja:

1. **`ConfigVersion.snapshot`** — puni snimak: vrijednosti postavki (uključujući `private.smtp.password`, `private.inbound.imap.password`, `private.security.captcha.secretKey`, `private.security.auditWebhook.secret`), nazivi i šeme usluga, SLA kalendari sa praznicima, šeme obrazaca, tijela šablona i koraci playbook-ova.
2. **`ChangeLog` replika** — `recordConfigVersionChange` piše `entityType = config_version` sa `reason`-om i **punim `before`/`after` snimkom**.
3. **`importMeta`** — kod uvoza paketa: `stepUp` (ko je potvrdio izvoz i zašto), ručna `mappings` mapiranja (prirodni ključ → lokalni id, dakle imena), plus provinijencija (okruženje, verzija, checksum, potpis).

Nije postojao ni delete path za verziju, pa **ništa nikad nije otišlo**: instalacija koja radi tri godine držala je svaki snimak svake verzije, dvaput u change-logu i jednom u metapodacima uvoza. `createdByUserId` je bio `SetNull` samo na brisanje korisnika — matrica anonimizacije nije postojala.

## 2. Rješenje

### 2.1 Nova retention kategorija `configContent`

| stavka | vrijednost |
| --- | --- |
| kategorija | `configContent` (12. kategorija retention okvira) |
| postavka | `private.privacy.retention.configContentDays` |
| default | **0** (isključeno — roka nema dok ga rukovalac/DPO ne odredi) |
| minimum | **365** dana |
| dry-run | **obavezan** (`retentionCategoriesRequiringDryRun`), kao za svaku kategoriju koja uklanja poslovni sadržaj |
| red izvršenja | poslije `knowledgeContent`, prije `audit` |
| sidro perioda | `COALESCE(activatedAt, createdAt)` — kada je verzija postala (ili je nastala kao) stanje instalacije |

Minimum je **365** jer je redakcija nepovratna: redaktovana verzija se više ne može diffati, izvoziti, testirati sjenom, aktivirati ni vratiti na nju. Isti period je i najkraći period `audit` kategorije — konfiguracijski sadržaj ne smije nestati prije revizorskog zapisa o istoj izmjeni.

### 2.2 Marker i pravilo „skelet ostaje, sadržaj odlazi" (migracija `20271220100000_w368_config_retention`)

```
ConfigVersion
  snapshotRedactedAt  TIMESTAMP  — kada je retention ispraznio snimak (aditivno, nullable)
```

Redaktovani snimak je **i dalje validan `ConfigSnapshot`** — prazna konfiguracija sa sačuvanim skeletom:

| ostaje | odlazi |
| --- | --- |
| `schemaVersion`, `capturedAt`, `scopes`, `rollbackOfVersion` | `settings` (sve vrijednosti, uključujući secrete) |
| broj verzije, status, `createdAt`, `activatedAt` | `routing.rules`, `routing.configuration` (uloga → marker) |
| `snapshotHash` / `snapshotBytes` (**preračunati**) | `sla.*` (kalendari, profili, pravila, eskalacije, matrica prioriteta) |
| `ChangeLog` trag (bez `reason`/`diff`) | `catalog.services`, `forms.versions`, `references.*` |
| provinijencija uvoza (okruženje, verzija, `exportedAt`, `appVersion`, `packageId`, potpis) | `templates` (šabloni + playbook koraci) |
| brojači sjenke (`sampleSize`, `ticketsWithMismatch`, omjeri) | `importMeta.stepUp`, `importMeta.mappings`, `importMeta.checksum` |
| — | `releaseNotes`, `createdByUserId`, `shadowedByUserId`, `shadowResult.actorUserId` |

Pošto je snimak i dalje parsabilan, lista i detalj rade i za isteklu verziju. Ali **odluke** ga odbijaju: `CONFIG_SNAPSHOT_REDACTED` (**409**, `context { version, redactedAt }`) na svih pet mjesta gdje se iz snimka odlučuje — `diff` (oba kraka), plan primjene (koji stoji ispred aktivacije), `shadow` (kandidat i baseline), `rollback` (cilj) i **izvoz paketa**. Bez te kapije prazna konfiguracija bi se čitala kao „obriši sve" — jedina instrukcija koju retention ne smije proizvesti.

### 2.3 Zašto je otisak preračunat, a ne obrisan

W3.67 je uveo `snapshotHash`/`snapshotBytes`. Redakcija piše novi sadržaj, pa **isti red** dobija novi otisak u istoj naredbi (`computeConfigSnapshotIntegrity` nad praznim snimkom). Posljedica: `snapshotIntegrity` ostaje `ok` — red je i dalje tačno ono što je aplikacija zapisala, samo prazno. `snapshotRedactedAt` je ono što ga razlikuje; da je otisak ostao stari, W3.67 kapija bi red proglasila `corrupt` i ekran bi prijavio korupciju koje nema.

### 2.4 Idempotencija i legal hold

- Idempotencija je **kolona**, ne marker u JSON-u: prazna konfiguracija se sadržajno ne razlikuje od stvarno prazne. Upis je compare-and-set (`where: { id, snapshotRedactedAt: null }`), pa dva workera ne mogu redaktovati isti red dvaput, a `items` broji samo redove koje je ovaj prolaz stvarno upisao.
- **Aktivna verzija se nikad ne dira** (`status <> 'ACTIVE'` je dio SQL predikata) — to je konfiguracija na kojoj instalacija radi.
- **Legal hold**: verzija koju je kreirao korisnik sa `legalHoldAt` se preskače (isti obrazac kao problem/change/knowledge executor).

### 2.5 Skener ne učitava snimak

Retention koji čita 8 MiB da bi ga zamijenio platio bi upravo ono što uklanja. Zato due-selekcija ide **jednim SQL upitom** koji projektuje samo ljusku (`snapshot -> 'scopes'`, `->> 'capturedAt'`, `-> 'rollbackOfVersion'`, `importMeta`, `shadowResult`, `releaseNotes IS NOT NULL`, `snapshotBytes`, `COALESCE(activatedAt, createdAt)`), a `COALESCE` sidro Prisma ne može izraziti u `where`-u. Batch je **25** verzija.

## 3. Površina

- **API:** `ConfigVersionResponse` nosi novo polje `snapshotRedactedAt: string | null` (prisutno na svakom redu, pa klijent ne mora pogađati starost servera); novo `CONFIG_SNAPSHOT_REDACTED` (409).
- **Privacy okvir:** kategorija je registrovana na svih šest mjesta (konstante + dry-run lista, red izvršenja, ključ postavke, minimum, loader mapa, definicija postavke) + `satisfies Record<RetentionCategory, string>` labele u privacy e-pošti i evidenciji obrade (BS/EN), pa prevod na novu kategoriju ne može tiho izostati.
- **Frontend:** `snapshotRedactedAt` u tipu i parseru (`critical-api-parsers`), bedž **„sadržaj istekao"** u listi (uz postojeći `corrupt` bedž), novi ključ greške u `mapConfigVersionError`, i18n (BS/EN) za bedž, grešku, postavku (key + help) i kategoriju retention ekrana; katalog postavki **528**.
- **Migracija:** `20271220100000_w368_config_retention` (aditivna, nullable). Readiness (`/health`) je vezan na nju, pa okolina bez primijenjene migracije ostaje fail-closed dok se ne primijeni — ista procedura kao kod `W3.67`.

## 4. Dokaz

- **Backend:** `config-snapshot-redaction.spec.ts` (7) — prazni sadržaj uz sačuvan skelet, parsabilnost, preračunat otisak (`ok`), `CONFIG_SNAPSHOT_REDACTED` sa kontekstom, `importMeta` bez `stepUp`/`mappings`/`checksum`, `shadowResult` bez aktera; `config-content-retention.executor.spec.ts` (6) — preview/okno/bajtovi, SQL predikat (nikad `ACTIVE`, nikad pod holdom, nikad već redaktovano), jedan transakcijski prolaz (snimak + identitet + `ChangeLog` replike), compare-and-set brojanje, „nema due redova"; `build-config-apply-plan.spec.ts` — plan odbija redaktovan red; `to-config-version-response.spec.ts` — polje u odgovoru.
- **Frontend:** lista prikazuje bedž samo na isteklom redu, parser čuva marker i odbija pogrešan tip, mapiranje greške, katalog postavki 528 (`settings-registry-coverage`).
- **Lokalno:** backend `privacy + settings + config-versioning + tickets/attachments` **123 suite / 696 testova** zeleno; `change-log + audit-log + common/database` **39 suite / 206 testova** zeleno; frontend **490 fajlova / 1 991 test** zeleno; `tsc -b` čist; `eslint` na izmijenjenim backend fajlovima čist.

## 5. Ograničenja (zapisana, ne prećutana)

1. Redakcija je **nepovratna**: rollback na verziju stariju od perioda više nije moguć. To je cijena matrice i zato je minimum 365 dana; rukovalac bira period.
2. Kopija u **backup-u** nosi stanje sa sobom — restore stare baze vraća i redaktovane redove kakvi su bili u tom backupu (ponovna redakcija je idempotentna i pokriva ih sljedeće noći).
3. `AuditLog` zapisi o istoj izmjeni imaju svoj period (`audit`), a `ChangeLog` replika se redaktuje **zajedno** sa snimkom, ne po svom roku.
4. E2E acceptance za ovaj paket nije pokrenut lokalno; gate je CI (jedinični/integracioni testovi + docs guard + `audit:traceability`).
