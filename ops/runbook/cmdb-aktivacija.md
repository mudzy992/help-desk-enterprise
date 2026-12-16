# Runbook: aktivacija modula Imovina (CMDB, paket 3.2)

Modul je zadano isključen. Dok je isključen, sve `/assets` rute vraćaju 404 `ASSETS_DISABLED`, a poslovi
(podsjetnici, uvoz, AD sinhronizacija) ništa ne rade. Uključivanje i isključivanje ne briše podatke.

Maintenance komande se izvršavaju iz repo checkouta kroz `ops/run-cli.sh`, jednu po jednu, u zasebnom
non-root Compose `operator` servisu. `OPS_TARGET_ENVIRONMENT` mora odgovarati `DEPLOYMENT_ENV` u `.env`; CLI
safety context ispisuje fingerprint ciljne baze prije plana/upisa. API/worker runtime ne sadrži operational CLI.

## 1. Provjera prije aktivacije
1. Migracije su primijenjene pri deployu (`20270112090000_cmdb_assets`, `20270119090000_cmdb_transfers`,
   `20270126090000_cmdb_type_routing`).
2. Redis ACL korisnik backend-a mora imati pristup redovima `asset-reminders`, `asset-import` i
   `asset-directory-sync`. Uz `+@all` i `~*` nema dodatnog posla.
3. ClamAV je dostupan, jer se potpisane prenosnice i šabloni skeniraju.

## 2. Uključivanje
Probni prolaz (ništa se ne upisuje):

```sh
printf '%s' '{"private.addons.cmdb": true}' | OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh apply-settings --dry-run
```

Upis:

```sh
printf '%s' '{"private.addons.cmdb": true}' | OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh apply-settings \
  --apply --reason "Aktivacija modula Imovina" --operator admin@firma.ba \
  --confirm "apply-settings@staging:<12-hex-target-fingerprint>"
```

Meniji „Imovina“ i „Moja oprema“ pojavljuju se nakon osvježavanja stranice.

## 3. Prve postavke (Postavke → Imovina)
- `private.assets.tag.prefix` (zadano `INV-`) i `private.assets.currency` (zadano `BAM`).
- `private.assets.locations.enabled`: zadano isključeno. Kao mjesto se tada prikazuje putanja OJ.
- Prenosnice: `private.assets.transfer.place` (mjesto na dokumentu), `.warehouseLabel`, `.numberFormat`
  (`{MM}-{NNNN}-{YYYY}`), `.defaultSignatoryUserId` i `.required` (zadano isključeno).
- Potpisnici: **Administracija → Organizacija → odabrana OJ → „Potpisnik prenosnica“**. Postavlja se na
  najvišoj OJ, a niže jedinice ga nasljeđuju.
- Šablon prenosnice: **Imovina → Tipovi i lokacije → Šablon prenosnice**. Preuzmite zadani šablon,
  prilagodite zaglavlje i logo u Wordu i ponovo ga učitajte.
- Uloga „Upravitelj imovine“ (`ASSET_MANAGER`) dodjeljuje se korisnicima iz nabavke ili IT-a, po OJ.

## 4. Početni podaci
Demo inventar, samo za staging (uklanja se s `--remove`). Komanda je **dry run po defaultu** i ispiše target,
plan i tačnu frazu potvrde za tu bazu; upis traži `--apply`, razlog, administrativnog operatora i otkucanu frazu
(W1.5). U produkciji dodatno `--allow-production` — demo podaci tamo ne idu bez tog eksplicitnog flaga.

```sh
# 1) probni prolaz: ništa se ne piše; ispiše se target i --confirm fraza
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-seed-demo
# 2) upis: zamijeni placeholder tačnom frazom iz koraka 1
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-seed-demo \
  --apply --reason "demo inventar za obuku" --operator admin@firma.ba \
  --confirm "assets-seed-demo@staging:<12-hex-target-fingerprint>"
# 3) uklanjanje: isti guardovi + --remove; demo imovina koju tiket referencira ostaje i bude prijavljena
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-seed-demo \
  --apply --remove --reason "čišćenje demo podataka" --operator admin@firma.ba \
  --confirm "assets-seed-demo@staging:<12-hex-target-fingerprint>"
```

Svaki upis ostavlja `cli.command.executed` u auditu (Administracija → Sigurnost → Audit) sa operatorom, razlogom,
otiskom ciljne baze i brojevima koje je run commitovao (`outcome=started` pa `completed`).

Uvoz iz Excela, prvo probni prolaz:

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-import \
  --type laptop --file - --name laptopi.xlsx --dry-run < laptopi.xlsx
```

Izlazni kod 3 znači da pregled ima greške.

AD računari, prvo probni prolaz, pa upis:

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-directory-sync --dry-run
```

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-directory-sync \
  --apply --reason "prvi sync" --operator admin@firma.ba \
  --confirm "assets-directory-sync@staging:<12-hex-target-fingerprint>"
```

Prije toga treba postaviti `private.assets.directorySync.baseDn` (OU s računarima). Automatsku
sinhronizaciju uključuje `private.assets.directorySync.enabled`.

## 5. Provjera nakon aktivacije
- **Moja oprema** se otvara za običnog korisnika. Registar za njega vraća 403.
- Probno zaduženje daje prenosnicu s brojem u formatu `MM-NNNN-GGGG`, a DOCX se otvara u Wordu.
- **Izvještaji** nude pet paketa „Imovina: …“, a **Imovina → Pregled** se otvara upravitelju s
  `asset.report.read`.
- Opterećenje (opcionalno): `perf/assets-list.js` (vidi `perf/README.md`), uz budžet p95 < 200 ms za
  registar.

## 6. Isključivanje
Isti postupak s vrijednošću `false`. Podaci ostaju i vraćaju se kad se modul ponovo uključi. Paketi
izvještaja o imovini tada nestaju iz liste, a zakazani izvještaji koji ih sadrže izostavljaju te pakete (razlog „paket isključen“ u historiji slanja).
