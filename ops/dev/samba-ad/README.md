# Testni Active Directory (Samba AD) + LAM

Samba 4 AD DC u Dockeru + **LAM** (LDAP Account Manager) web UI — testno LDAP/AD
okruženje za verifikaciju konekcija helpdesk aplikacije (LDAPS sync) i slobodno
upravljanje OU stablima, korisnicima i grupama.

> Samo za testno okruženje. Nikad ne povezivati s produkcijskim domenom.

Sadržaj:

1. [Servisi i mreža](#1-servisi-i-mreža)
2. [Varijable okruženja](#2-varijable-okruženja)
3. [Deploy (Coolify)](#3-deploy-coolify)
4. [Prvi start i verifikacija](#4-prvi-start-i-verifikacija)
5. [Upravljanje OU stablima (LAM)](#5-upravljanje-ou-stablima-lam)
6. [Vanjski LDAP alat preko SSH tunela](#6-vanjski-ldap-alat-preko-ssh-tunela)
7. [CA certifikat za helpdesk backend](#7-ca-certifikat-za-helpdesk-backend)
8. [Seed podaci i testni scenariji](#8-seed-podaci-i-testni-scenariji)
9. [Povezivanje helpdesk aplikacije](#9-povezivanje-helpdesk-aplikacije)
10. [Rješavanje problema](#10-rješavanje-problema)
11. [Uklanjanje](#11-uklanjanje)
12. [Domain join Windows mašine](#12-domain-join-windows-mašine)

---

## 1. Servisi i mreža

| Servis | Šta je | Pristup |
|---|---|---|
| `samba-ad` | Samba 4 AD DC (LDAP + LDAPS + Kerberos + interni DNS) | `ldaps://<SAMBA_FQDN>:636` sa mreže `db_net`; sa hosta preko `127.0.0.1:<LDAPS_HOST_PORT>` (loopback, **nije javno**) |
| `samba-lam` | LAM web UI (LDAP Account Manager) | preko Coolify FQDN-a (npr. `https://ldap.ba101.top`) |
| `samba-ad-vpn` | WireGuard VPN za Windows domain join (§12) | `UDP 51820` (`VPN_PORT`); tunel vidi docker mrežu — AD portovi ostaju interni |

Mreže: `db_net` (eksterna, dijele je backend/worker helpdesk aplikacije) i
`default` (za Coolify proxy). Trajni podaci su u named volumenima `samba-data`,
`samba-etc`, `samba-export`, `lam-config` i `wg-config` (WireGuard ključevi) —
redeploy ih ne briše.

Fajlovi:

| Fajl | Namjena |
|---|---|
| `Dockerfile`, `entrypoint.sh` | Debian + Samba. Domen se provizionira pri prvom startu; entrypoint **validira konzistentnost** hostname/realm/FQDN i izvozi CA u `export/samba-ca.pem`. |
| `Dockerfile.lam`, `lam-init.sh`, `templates/` | LAM sa **Active Directory profilom** (windowsUser/windowsGroup moduli, tree view, OU editor). `lam-init.sh` popravlja nepotpun config direktorij (vidi §10) i osigurava AD profil na svakom startu. |
| `docker-compose.yml` | Servisi (AD + LAM + WireGuard), env interpolacija, LDAPS na loopback, healthcheck. |
| `docker-compose.join.yml` | Varijanta s AD join portovima za Windows domenu — put B (§12.3). |
| `seed.sh` | Demo stablo po uzoru na produkciju (vidi §8), korisnici s dijakriticima, bind nalog, grupe uloga, radne stanice, rubni slučajevi. `--bulk N` za test paginacije. |
| `scenario.sh` | Izmjene za checklistu verifikacije (premještanje, deaktivacija, uloge…). |
| `apply-settings.sh` | Upis svih AD/LDAPS postavki u helpdesk aplikaciju odjednom. |

### 1.1 Oblik stabla (kao u produkciji)

Domena je korijen, a ispod nje su organizacioni (funkcionalni) OU-ovi — isti oblik
kao u *Active Directory Users and Computers*:

```
servicedesk.local                          ← domena (SAMBA_REALM)
├── Grupe                                  ← grupe (HD-Administratori, HD-Agenti, …)
├── Korisnici                              ← korisnici + OU-ovi org. jedinica
│    ├── Direkcija
│    │    └── IT
│    ├── Podružnica Zenica
│    │    ├── Visoko
│    │    └── Kakanj
│    ├── Podružnica Sarajevo (Ilidža, …)
│    └── …
├── Ostali Accounti                        ← servisni nalozi (svc-helpdesk, …)
└── Radne stanice                          ← računari (PC-…)
```

Stablo je **potpuno slobodno** — `seed.sh` kreira samo gornji demo primjer; svoje
OU-ove (npr. podružnice, pogone, službe) kreirate sami preko LAM-a (§5) ili LDAP
alata (§6), bilo gdje ispod domene, u neograničenoj dubini.

## 2. Varijable okruženja

Lokalno: `cp .env.example .env` pa urediti (`.env` nije u gitu). Na serveru: sve
ključeve iz tabele zalijepiti u **Coolify → Environment** resursa.

| Ključ | Default | Napomena |
|---|---|---|
| `SAMBA_REALM` | `SERVICEDESK.LOCAL` | DNS domena AD-a. Default je neutralan (`servicedesk`) — **nikad domena klijenta**; prilagođeni domen ide u `.env`/Coolify. |
| `SAMBA_DOMAIN` | `SERVICEDESK` | NetBIOS ime domena (≤ 15 znakova). |
| `SAMBA_HOSTNAME` | `dc1` | Ime DC-a. |
| `SAMBA_FQDN` | `dc1.servicedesk.local` | **MORA biti `<SAMBA_HOSTNAME>.<SAMBA_REALM u malim slovima>`** — to ime nosi TLS certifikat i DNS alias; bez toga LDAPS verifikacija pada. |
| `SAMBA_IP` | `172.22.0.10` | Fiksni IP u `db_net` mreži — bez njega svaki redeploy mijenja IP, a Samba DNS nagomilava stare A zapise za DC (Windows join pada, §12.6). |
| `LDAP_BASE_DN` | `dc=servicedesk,dc=local` | Oznake realma: `DC=firma,DC=local`. |
| `LDAP_BIND_USER` | `cn=Administrator,cn=Users,…` | Login DN za LAM (admin domena). |
| `SAMBA_ADMIN_PASSWORD` | — | Lozinka Administratora (obavezno; min. 8, velika/mala slova, broj, znak). |
| `SVC_BIND_PASSWORD` | `Bind-Lozinka-2026!` | Lozinka bind naloga `svc-helpdesk` (pravi ga `seed.sh`). |
| `SEED_USER_PASSWORD` | `Test-Lozinka-2026!` | Lozinka seed korisnika. |
| `SEED_MAIL_DOMAIN` | `servicedesk.local` | Domena u e-mail adresama seed korisnika (može se razlikovati od realma). |
| `LAM_MASTER_PASSWORD` | `Promijeni-LAM-2026!` | LAM master lozinka (config UI). |
| `LAM_LANG` | `en_US` | Jezik LAM-a. |
| `LDAPS_HOST_PORT` | `636` | Port na `127.0.0.1` hosta za LDAPS (samo loopback). |
| `AD_JOIN_BIND` | `127.0.0.1` | Bind adresa za domain-join portove (53/88/464/389/445/135/RPC/3268). `127.0.0.1` = zatvoreno; za Windows join postavi na IP servera (§12) + firewall. |
| `AD_RPC_PORT_RANGE` | `49152-49252` | Dinamički RPC opseg (entrypoint ga upisuje u smb.conf, kompozicija objavljuje). Za RSAT/ADUC proširiti (§12). |
| `VPN_SERVER_URL` | `auto` | WireGuard endpoint u klijent konfigu — **postavi na DDNS hostname** (npr. `sql.ba101.top`), nikad IP (§12.1). |
| `VPN_PORT` | `51820` | UDP port WireGuarda (host + klijent konfig). |
| `VPN_PEERS` | `win10` | Imena peer-ova (zarezom) → `/config/peer_<ime>/peer_<ime>.conf`. |
| `VPN_PEER_DNS` | `172.22.0.10` | DNS klijenta kroz tunel (Samba interni DNS). |
| `VPN_ALLOWED_IPS` | `10.13.13.0/24,172.22.0.0/16` | AllowedIPs u peer konfigu (split tunnel). |

Primjer za prilagođeni domen `FIRMA.LOCAL`:

```bash
SAMBA_REALM=FIRMA.LOCAL
SAMBA_DOMAIN=FIRMA
SAMBA_HOSTNAME=dc1
SAMBA_FQDN=dc1.firma.local        # mala slova!
LDAP_BASE_DN=DC=firma,DC=local
LDAP_BIND_USER=cn=Administrator,cn=Users,DC=firma,DC=local
SEED_MAIL_DOMAIN=firma.local
```

## 3. Deploy (Coolify)

Svaki push na granu resursa pokreće redeploy (auto-deploy). Postavke resursa:

1. **Build pack:** Docker Compose.
2. **Base Directory:** `/ops/dev/samba-ad` ← obavezno (compose odatle gradi slike
   i od tamo traži `.env`).
3. **Docker Compose Location:** `/docker-compose.yml`.
4. **Environment:** svi ključevi iz §2 (Coolify ih prosljeđuje kao `.env` za
   interpolaciju — compose ih čita preko `environment:` mapiranja).
5. **Domains:** na servisu `samba-lam` → `https://ldap.ba101.top` (Coolify/Traefik
   radi TLS). Servis `samba-ad` **nema** javni FQDN.
6. Mreža `db_net` mora postojati na serveru (dijeli je glavni helpdesk stack).

> Historijska napomena: ranija verzija je tražila `env_file: .env` pored
> compose-a, što je ostavljalo `samba-ad` bez lozinki (restart loop) jer Coolify
> svoj `.env` piše u radni direktorij resursa. Sada se okruženje čita isključivo
> preko `${...}` interpolacije — radi i lokalno (compose sam čita `.env`) i pod
> Coolify-jem.

Lokalno (bez Coolify-ja):

```bash
cd ops/dev/samba-ad
cp .env.example .env        # promijeniti lozinke
docker compose up -d --build
docker compose exec samba-ad seed.sh
```

> **Napomena — imena kontejnera kod Coolifyja:** Coolify pokreće compose pod
> svojim project imenom i imenuje kontejnere `servis-<uuid>-<vrijeme>` (npr.
> `samba-ad-w4xg...-20261213T193341`). `docker compose exec` iz klona repoa
> zato ne nalazi servise ("is not running") — koristi `docker exec` sa imenom
> kontejnera:
>
> ```bash
> docker ps --format '{{.Names}}\t{{.Status}}' | grep samba    # vidi kontejnere
> docker exec "$(docker ps --format '{{.Names}}' | grep '^samba-ad-' | grep -v -- '-vpn-')" <komanda>
> ```
>
> Komande u ostatku README-a pišu `docker compose exec <servis>` (lokalni
> compose) — kod Coolifyja ih zamijeni gornjim oblikom (detalji u §12).

## 4. Prvi start i verifikacija

Prvi start provizionira domen (traje 30–60 s). Kontrola:

```bash
# logovi — traži "CA certificate successfully exported" i "Starting Samba AD DC"
docker compose logs samba-ad

# zdravlje (healthcheck radi ldapsearch preko LDAPS-a)
docker compose ps

# brzi LDAPS test iz samba-ad kontejnera
docker compose exec samba-ad bash -c \
  'LDAPTLS_CACERT=/export/samba-ca.pem ldapsearch -H ldaps://dc1.servicedesk.local:636 \
   -D "CN=svc-helpdesk,OU=Ostali Accounti,DC=servicedesk,DC=local" -w "$SVC_BIND_PASSWORD" \
   -b "OU=Korisnici,DC=servicedesk,DC=local" "(mail=*)" mail | grep -c ^mail:'
```

(Prilagoditi DN-ove svom domenu.)

## 5. Upravljanje OU stablima (LAM)

Otvorite `https://ldap.ba101.top` → preusmjerava na LAM.

**Prijava** (ekran *LAM login*):

- Server: `lam` (već podešen — ServerURL, baze i admin DN dolaze iz okruženja);
- User: `cn=Administrator,cn=Users,DC=…` (ili drugi admin DN iz `LDAP_BIND_USER`);
- Password: `SAMBA_ADMIN_PASSWORD`.

**Kreiranje OU stabla „kako želite" (isto kao u ADUC-u — domena → OU-ovi):**

1. **Tools → Tree view** — klik na vrh domene (npr. `dc=servicedesk,dc=local`) →
   desni klik → *Create* → tip `organisationalUnit` (npr. `Grupe`, `Korisnici`,
   `Ostali Accounti`, `Radne stanice` ili bilo koji svoj OU), pa unutar njega
   dalje pod-OU-e, korisnike (`user` — pravi AD nalog sa `sAMAccountName`),
   grupe (`group`), računare (`host`) itd. Stablo je potpuno slobodno — ništa
   nije unaprijed obavezno (demo stablo iz §8 je samo početni primjer).
2. **Tools → OU editor** — premještanje/preimenovanje OU-a.
3. Kartica **Users** / **Groups** — pregled i uređivanje kroz cijelo stablo
   (`suffix_user`/`suffix_group` = `LDAP_BASE_DN`, traži se po cijelom stablu).

Profil je **Active Directory** (moduli `windowsUser`, `windowsGroup`, `windowsHost`),
pa su polja i atributi pravi AD (givenName/sn, mail, company, department,
userAccountControl…) — što LDAPS sync helpdesk aplikacije i očekuje.

## 6. Vanjski LDAP alat preko SSH tunela

LDAPS nije javno izložen. Za alate s radne stanice (npr. **Apache Directory
Studio**) koristi se SSH tunel (isti pristup kao za Redis u
`ops/uputstvo-verifikacije.md`):

1. **CA certifikat** (za verifikaciju TLS-a) preuzmite na radnu stanicu:

   ```bash
   # iz kloniranog repoa na serveru; ili: docker exec <samba-ad kontejner> cat /export/samba-ca.pem
   docker compose exec samba-ad cat /export/samba-ca.pem > samba-ca.pem
   ```

2. **Hosts zapis** na radnoj stanici (da ime u certifikatu odgovara — certifikat
   nosi `<SAMBA_FQDN>`, defaultno `dc1.servicedesk.local`):

   ```
   127.0.0.1 dc1.servicedesk.local
   ```

3. **Tunel** (držati otvorenim tokom rada):

   ```bash
   ssh -N -L 636:127.0.0.1:636 administrator@sql.ba101.top -p 2222
   ```

   (Ako je `LDAPS_HOST_PORT` drugačiji, promijeniti cilj u `127.0.0.1:<port>`.)

4. **Apache Directory Studio** — nova veza:
   - Host: `dc1.servicedesk.local` (iz hosts zapisa), port `636`, **LDAP over SSL**;
   - Trust store: uvezite `samba-ca.pem` (Connection Options → SSL/TLS);
   - Bind DN: `cn=Administrator,cn=Users,DC=servicedesk,DC=local` + `SAMBA_ADMIN_PASSWORD`
     (ili `cn=svc-helpdesk,OU=Ostali Accounti,DC=servicedesk,DC=local` +
     `SVC_BIND_PASSWORD` za read-only pristup).

## 7. CA certifikat za helpdesk backend

Samba koristi vlastiti (self-signed) CA — entrypoint ga **generiše pri prvom
startu** (Samba to ne radi sama) i izvozi u `export/samba-ca.pem`. Aplikacija
uvijek verifikuje certifikat,
pa se CA mora dati backendu i workeru (isto kao u
`docs/ops/test-okruzenje-1.8.md` §1.2):

1. Na serveru: `base64 -w0 ops/dev/samba-ad/export/samba-ca.pem` (fajl je na
   `samba-export` volumenu; pristupa mu se i preko `docker compose exec samba-ad cat /export/samba-ca.pem`).
2. U Coolify Environment za **backend i worker**: `AD_LDAPS_CA_CERT_BASE64=<ispis>`
   (`AD_LDAPS_CA_CERT_PATH` ostaje prazan), pa redeploy.

## 8. Seed podaci i testni scenariji

`seed.sh` je idempotentan (postojeće objekte preskače) i kreira demo sadržaj po
uzoru na produkcijski oblik (§1.1): funkcionalne OU-ove **`Grupe`, `Korisnici`,
`Ostali Accounti`, `Radne stanice`** ispod domene, org. jedinice ispod
`Korisnici` (Direkcija/IT, Podružnica …/grad), 30+ korisnika s č/ć/š/ž/đ,
servisne naloge (`svc-helpdesk` — bind bez isteka lozinke, `svc.monitoring`),
grupe `HD-Administratori` i `HD-Agenti`, demo radne stanice (`PC-VISOKO-01`, …),
rubne slučajeve (korisnik bez e-maila, onemogućen nalog). Na kraju ispisuje tačne
DN-ove za postavke.

> **Lozinka bind naloga (`svc-helpdesk`)** se pri svakom pokretanju `seed.sh`
> sinhronizuje s `SVC_BIND_PASSWORD` iz okruženja kontejnera (Coolify env).
> Postojeći objekti se preskaču, ali se lozinka uvijek osvježava — dakle
> promjena u env + redeploy + `./seed.sh` je dovoljna; bez toga vrijedi
> lozinka iz trenutka prvog kreiranja naloga (fallback: `Bind-Lozinka-2026!`).

```bash
docker compose exec samba-ad seed.sh            # osnovni skup
docker compose exec samba-ad seed.sh --bulk 500 # + N generisanih korisnika
./seed.sh                                       # i s hosta (auto-pronalazi kontejner)
```

`scenario.sh` (move/disable/enable/rename/role/safeguard/restore) — vidi
checklistu u `docs/ops/test-okruzenje-1.8.md` §2.1.

## 9. Povezivanje helpdesk aplikacije

Sve postavke odjednom (s servera, iz ovog direktorija), samo na disposable development stacku:

```sh
OPS_TARGET_ENVIRONMENT=development ./apply-settings.sh --dry-run
# Pregledaj target i frazu; ponovi samo uz aktivnog admina i tačnu confirmation phrase.
OPS_TARGET_ENVIRONMENT=development OPS_OPERATOR=admin@firma.ba \
  OPS_CONFIRM='apply-settings@development:<fingerprint>' ./apply-settings.sh --apply
```

Skripta čita `.env` (SVC_BIND_PASSWORD, SAMBA_FQDN/SAMBA_HOSTNAME/SAMBA_REALM,
LDAP_BASE_DN) i šalje `private.auth.*` payload samo na stdin `ops/run-cli.sh`, koji ga
izvršava u zasebnom non-root `operator` imageu. API/worker kontejner se ne koristi; target environment
mora odgovarati `DEPLOYMENT_ENV` u root Compose `.env`.

## 10. Rješavanje problema

**LAM log: `sed: can't read .../config.cfg: No such file or directory`** → poznat
problem baznog imagea: upstream `start.sh` očekuje `config.cfg`, a config volumen
može biti nepotpun (bez `config.cfg`), pa kontejner pada. `lam-init.sh` (naš init
sloj) ga kreira iz uzorka/šablona prije starta — ako se greška i dalje javlja,
provjerite da se koristi `Dockerfile.lam` (servis `samba-lam` mora imati `build:`).

**LAM log: `cp: not writing through dangling symlink .../config.cfg`** → u volumenu
je ostao `config.cfg` kao symlink na nepostojeći fajl. `lam-init.sh` uklanja takve
symlinkove prije kreiranja pravog fajla — ako se greška ponavlja, provjerite da je
novi `lam-init.sh` aktivan (redeploy).

**LAM login pada s „Can't contact LDAP server"** → DC još nije spreman (prvi
provisioning) ili `LDAP_SERVER` ne odgovara certifikatu. Provjerite
`docker compose logs samba-ad` i konzistentnost iz §2.

**entrypoint: `GREŠKA: SAMBA_FQDN ... nije u skladu s hostname+realm`** → okruženje
je nekonzistentno; slijedite upravo vrijednosti koje ispisuje greška (§2, pravilo
o malim slovima). Bez toga backend ne može verifikovati TLS certifikat.

**entrypoint: `ERROR: Samba CA certificate not found`** → ne bi se trebalo
javljati: Samba pri proviziji ne generiše TLS certifikate (samo `private/tls`
direktorij), pa ih entrypoint **sada sam generiše** (self-signed CA + server cert
s SAN-ovima) ako nedostaju. Ako se greška ipak javi, provjerite da `openssl`
postoji u kontejneru i log iznad (da je generisanje prošlo bez greške).

**entrypoint: „UPOZORENJE: ... provizija nije završena (nema krb5.conf)"** →
proizvodnja domena je bila prekinuta prije kraja (npr. redeploy usred prvog
starta). Entrypoint briše nepotpuno stanje i provizionira ponovo (sadržaj
testnog AD-a se u tom slučaju gubi). Izbjegavajte deploy/restart dok prvi start
(provizija, ~30–60 s) ne završi.

**entrypoint: `baza je provizionirana za realm ...`** → promijenjen je
`SAMBA_REALM` nakon provizije. Nova domena zahtijeva brisanje starih podataka —
na serveru pokrenite **`./reset.sh`** (ili `docker compose down -v`; briše
`samba-data`/`samba-etc`/`samba-export`/`lam-config`!) pa ponovni start i `seed.sh`.

**`ldapwhoami` javlja „Extended Operation(1.3.6.1.4.1.4203.1.11.3) not supported"**
→ nije greška autentikacije: Samba AD ne podržava OpenLDAP „Whoami" produženu
operaciju koju `ldapwhoami` alat šalje nakon binda — bind je zapravo prošao.
Za verifikaciju kredencijala koristite `ldapsearch`, npr.:

```bash
LDAPTLS_REQCERT=never ldapsearch -LLL -x -H ldaps://127.0.0.1:636 \
  -D 'CN=svc-helpdesk,OU=Ostali Accounti,DC=servicedesk,DC=local' \
  -w '<lozinka>' -s base -b 'DC=servicedesk,DC=local' dn
```

**Port `636` je zauzet na hostu** → postavite `LDAPS_HOST_PORT` (npr. `1636`) u
okruženju i prilagodite SSH tunel.

**Backend „Test veze" pada iako LAM radi** → LAM ne verifikuje certifikat
(`LAM_DISABLE_TLS_CHECK=true`), backend verifikuje. Provjerite `SAMBA_FQDN` (§2) i
`AD_LDAPS_CA_CERT_BASE64` (§7).

## 11. Uklanjanje

```bash
./reset.sh                  # briše samba-ad/samba-lam kontejnere i SVE volumene
# ili ručno:
docker compose down -v      # briše i volumene (samba-data, samba-etc, lam-config, ...)
```

`reset.sh` radi i mimo compose projekta — kontejnera traži preko volumena koje
montira (Coolify ih imenuje po svojoj šemi) — zgodno i kod promjene realma (vidi §10).

---

## 12. Domain join Windows mašine

Windows 10/11 se joina na testnu domenu (`SERVICEDESK.LOCAL`) isto kao na pravi
Active Directory — Samba 4 AD DC je puni domenski kontroler. Dva puta:

| Put | Kada koristiti | Šta treba |
|---|---|---|
| **A. WireGuard VPN (preporučeno)** | radi uvijek — i iza dinamičkog javnog IP-a, i kad ISP blokira AD portove, i kad host drži 445 | jedan UDP port; WireGuard aplikacija na VM-u |
| **B. Direktni AD portovi (alternativa)** | host ima slobodne AD portove i stabilnu putanju do VM-a | `AD_JOIN_BIND`, port-forward za 8+ portova, hosts fajl |

LDAPS (636) nije potreban za join ni na jednom putu i ostaje interni.

### 12.1 A — WireGuard: priprema servera

1. **Coolify → Environment** (pa redeploy):

   ```bash
   VPN_SERVER_URL=<DDNS hostname servera>     # npr. sql.ba101.top — NE IP!
   ```

   Endpoint u klijent konfigu mora biti **hostname** (DDNS) — kad se javni IP
   promijeni, konfig ostaje važeći. Ostalo ima defaulte: `VPN_PORT=51820`,
   `VPN_PEERS=win10`, `VPN_PEER_DNS=172.22.0.10`. Servis `samba-ad-vpn` diže
   se uz ostatak kompozicije (iz `docker-compose.yml` — bez prebacivanja
   Docker Compose Location).

2. **Ruter** (ako je server iza NAT-a): port-forward **UDP `VPN_PORT` (51820)**
   → LAN IP servera. Može ostati i potpuno otvoren — bez kriptografskog ključa
   je port beskoristan.

3. **Uzmi klijent konfig** — na serveru koristi `docker exec` sa imenom
   kontejnera (Coolify imenuje kontejnere `servis-<uuid>-<vrijeme>`; obični
   `docker compose exec` iz klona gleda drugi projekat i javlja
   "is not running"):

   ```bash
   docker exec "$(docker ps --format '{{.Names}}' | grep '^samba-ad-vpn-')" \
       cat /config/peer_win10/peer_win10.conf
   ```

   (Lokalno, bez Coolify-a: `docker compose exec samba-ad-vpn cat ...`;
   QR kod: `docker exec <kontejner> /app/show-peer win10`.)

   U fajlu provjeri prije importa:
   - `Endpoint = <DDNS hostname>:51820` — ako piše IP, `VPN_SERVER_URL` nije
     bio postavljen pri generisanju: postavi ga pa za svjež konfig promijeni
     `VPN_PEERS` (npr. `win102`) i redeploy — novi peer dobija novi konfig;
   - `AllowedIPs = 10.13.13.0/24, 172.22.0.0/16` (split tunnel) — postavlja
     ga `ALLOWEDIPS` env pri regeneraciji konfa. Ako još piše
     `0.0.0.0/0, ::/0` (full tunnel — sav saobraćaj VM-a ide kroz server),
     promijeni ručno u navedeno; oba oblika rade za join, split je bolji;
   - `DNS = 172.22.0.10`.

### 12.2 A — WireGuard: klijent na Windows VM

1. Instaliraj **WireGuard for Windows** (wireguard.com/install).
2. *Import tunnel(s) from file* → odaberi preuzeti `.conf` → **Activate**.
3. Provjera (CMD):

   ```cmd
   ping 172.22.0.10
   nslookup dc1.servicedesk.local
   ```

   Oba moraju raditi — **bez hosts fajla** i bez dodatnih mrežnih postavki.

Napomene: dok je tunel aktivan, DNS klijenta je Samba interni DNS (internet
radi preko forwardera); tunel mora biti aktivan za join i domenske operacije
(Windows kasnije pamti logon i bez njega, ali sync/GPO rade samo kroz tunel).
Kroz tunel VM vidi cijelu docker mrežu `172.22.0.0/16` (bonus: i helpdesk
backend za debug).

### 12.3 B — Direktni AD portovi (alternativa)

1. Provjeri da li su AD portovi slobodni na hostu (445 je često zauzet — npr.
   smbd/ksmbd ili zaostali kontejner):

   ```bash
   sudo ss -lntp | grep -E ':(53|88|389|445|135|3268) '
   docker ps --format '{{.Names}}  {{.Ports}}' | grep -E '445|636'
   ```

   - **zaostali kontejner** (npr. `samba-ad-...` starog datuma): `docker rm -f <ime>` pa nastavi;
   - **servis koji ti ne treba** (obično `smbd`/`ksmbd` koji dođu uz Linux
     server): zaustavi ga i spriječi start pri bootu:

     ```bash
     sudo ss -lntp | grep 445               # vidi koji proces drži port
     sudo systemctl disable --now smbd      # ili: ksmbd, nmbd
     sudo ss -lntp | grep 445               # mora biti prazno
     ```
   - **servis koji mora ostati**: direktna objava portova ne može raditi
     (host port može imati samo jednog vlasnika) — koristi put A (WireGuard).

2. U **Coolify → General → Docker Compose Location** promijeni na
   `/docker-compose.join.yml` (ista kompozicija + AD join portovi; nazad na
   `/docker-compose.yml` kad ti join više ne treba) pa redeploy-aj.

3. U **Coolify → Environment** postavi bind adresu za AD portove:

   ```bash
   AD_JOIN_BIND=0.0.0.0
   ```

   `0.0.0.0` = sluša na svim lokalnim interfejsima (javni IP se može mijenjati
   — ne utiče). Iza rutera: port-forward za portove ispod → LAN IP servera.
   **Firewall-om ograniči pristup gdje možeš** — izložen AD DC je meta čak i
   kao testni.

4. Firewall/forward (ruter + host + eventualni provider) — ka IP-u Windows
   mašine/VM-a:

   | Port | Protokol | Zašto |
   |---|---|---|
   | `53` | TCP + UDP | DNS — Windows **mora** koristiti DC kao DNS server |
   | `88` | TCP + UDP | Kerberos |
   | `464` | TCP + UDP | promjena lozinke |
   | `389` | TCP + UDP | LDAP + **CLDAP (UDP 389 = DC locator — bez njega join pada)** |
   | `445` | TCP | SMB (SYSVOL, netlogon) |
   | `135` | TCP | RPC endpoint mapper |
   | `49152–49252` | TCP | dinamički RPC (`AD_RPC_PORT_RANGE`) |
   | `3268` | TCP | Global Catalog |

   Napomena: neki ISP-i blokiraju dolazni 88/445 — u tom slučaju ovaj put ne
   može proći i ostaje put A.

5. **Hosts fajl na VM-u (bez njega ne radi)** — Samba DNS za
   `dc1.servicedesk.local` vraća IP docker mreže (`172.22.0.10`) koji nije
   rutabilan van hosta. U `C:\Windows\System32\drivers\etc\hosts` (Notepad
   kao Admin):

   ```
   <javni IP servera>    dc1.servicedesk.local
   ```

   **Pri svakoj promjeni javnog IP-a ovaj red (i DNS ispod) treba ažurirati**
   — glavni razlog zašto je put A bolji iza dinamičkog IP-a.

6. DNS na VM = `<javni IP servera>` (samo njega) + provjera:

   ```cmd
   nslookup dc1.servicedesk.local <javni IP servera>
   ```

### 12.4 Vrijeme (oba puta)

Kerberos traži razliku satova < 5 min. Neka oba sistema budu NTP-sinhronizovana;
ako nisu, podesi sat na VM-u prije joina. Provjera:

```cmd
w32tm /stripchart /computer:dc1.servicedesk.local /samples:5 /dataonly
```

### 12.5 Join korak-po-korak (oba puta)

1. Mreža VM-a spremna: **put A** — tunel aktivan (§12.2); **put B** — hosts
   red + DNS kao u §12.3.
2. (Preporuka) pre-kreiraj computer računar u `OU=Radne stanice` i postavi
   hostname VM-a na to ime prije joina (inače objekat završi u `CN=Computers`,
   ne u našem OU):

   ```bash
   docker exec "$(docker ps --format '{{.Names}}' | grep '^samba-ad-' | grep -v -- '-vpn-')" \
       samba-tool computer create WIN10-VM \
       --computerou="OU=Radne stanice" --description="Test VM"
   ```

3. System Properties → Computer name → Change → Domain: `servicedesk.local`
   → credentials `SERVICEDESK\administrator` + `SAMBA_ADMIN_PASSWORD` → restart.

   Ili PowerShell (Admin):

   ```powershell
   Add-Computer -DomainName servicedesk.local -Credential (Get-Credential) -Restart
   ```

4. Poslije restarta: login sa `SERVICEDESK\<korisnik>` — seedovani demo
   korisnici (`SEED_USER_PASSWORD`, §8) ili novi preko LAM-a (§5). Neka se
   vrijeme sinkronizuje s domenom: `w32tm /config /syncfromflags:domhier /update`.

### 12.6 Problemi

**Put A (WireGuard):**
- **Tunel se ne diže** — `docker compose logs samba-ad-vpn`; na hostu bez
  WireGuard kernel modula javi grešku (moderni Linux ga ima u kernelu).
- **`ping 172.22.0.10` radi, `nslookup` ne** — u `.conf` fajlu nedostaje
  `DNS = 172.22.0.10` ili `AllowedIPs` nema `172.22.0.0/16` (§12.1 korak 3).
- **Join javlja „An AD DC for the domain ... could not be contacted" iako je
  tunel aktivan** — Windows ima dva DNS-a: LAN/router vraća NXDOMAIN za domenu
  i pobjeđuje u trci odgovora. Provjera: `nslookup dc1.servicedesk.local
  172.22.0.10` mora raditi, a `nslookup dc1.servicedesk.local` (bez servera)
  pokazuje `Server:` — ako je router, to je uzrok (u Details >> greške:
  `0x0000232B` = DNS NXDOMAIN). Rješenje tokom joina: isključi LAN adapter
  (Network Connections → Disable) ili spusti metric WG adaptera
  (`Set-NetIPInterface -InterfaceAlias peer_win10 -InterfaceMetric 5`), pa
  `ipconfig /flushdns` i ponovi join.
- **Join javlja „could not be contacted" jer `dc1.servicedesk.local` vraća
  stare IP-ove** — Samba pri svakom startu registrira A zapise za sve
  interfejse kontejnera (uklj. Coolify mrežu `10.0.22.x`) i ne briše stare;
  Windows je spajao na mrtve IP-ove. Entrypoint to sada **sam rješava**
  (dns-heal: A zapisi = `SAMBA_IP`, §2) — redeploy + `ipconfig /flushdns` na
  VM + ponovi join. Provjera: `nslookup dc1.servicedesk.local 172.22.0.10`
  mora vratiti tačno `SAMBA_IP`. Ručno (ako treba): `docker exec <samba-ad>
  bash -c 'samba-tool dns delete dc1 servicedesk.local dc1 A <stari-ip>
  -Uadministrator%"$SAMBA_ADMIN_PASSWORD"'`.
- **`Endpoint` u konfigu je IP, ne hostname** — `VPN_SERVER_URL` nije bio
  postavljen pri generisanju konfiga (§12.1 korak 3).
- **Radi samo dok javni IP ostane isti** — opet je Endpoint IP umjesto DDNS
  hostnama (gornja stavka).

**Put B (direktni portovi):**
- **"Domain controller ... could not be contacted"** — provjeri `nslookup
  dc1.servicedesk.local <IP>`, hosts fajl (§12.3 korak 5) i prolaz UDP 53/389.
- **"clock skew too great" / `KRB_AP_ERR_SKEW`** — satovi (§12.4).
- **`failed to bind host port ...: address already in use`** pri deployu —
  nešto na hostu drži taj port (§12.3 korak 1); za brzi povratak na zeleno:
  vrati Docker Compose Location na `/docker-compose.yml`.
- **ADUC/RSAT ne otvara OU-e (RPC greške)** — proširi `AD_RPC_PORT_RANGE` na
  `49152-65535` (entrypoint sam usklađuje smb.conf) pa redeploy; napomena:
  docker-proxy tada pravi po jedan proces po portu.
- **`nslookup` radi a spajanje ne** — Windows mDNS za `.local`; koristi FQDN
  ili dodaj domenu u DNS suffix listu.
