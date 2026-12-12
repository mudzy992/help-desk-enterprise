#!/usr/bin/env bash
# Seeds a client-like OU tree, users and role groups into the test domain.
# Stablo prati produkcijski oblik (domena → funkcionalni OU-ovi, kao u ADUC-u):
#   <domena>
#   ├── Grupe                 grupe (HD-Administratori, HD-Agenti)
#   ├── Korisnici             korisnici + OU-ovi org. jedinica (Direkcija, Podružnica …)
#   ├── Ostali Accounti       servisni nalozi (svc-helpdesk, svc.monitoring)
#   └── Radne stanice         računari (demo radne stanice)
# Idempotent: existing objects are skipped. Usage (inside the container):
#   seed.sh                 # base data set (~30 users)
#   seed.sh --bulk 500      # plus N generated users in OU=Masovni
set -uo pipefail
# Pokrenuto na hostu → proslijedi u kontejner (samba-tool radi samo nad bazom DC-a).
# Kontejner se traži preko imena (radi i kad Coolify koristi vlastito ime compose
# projekta); ime se može zadati i preko SAMBA_CONTAINER=<ime>.
if [ ! -f /var/lib/samba/private/sam.ldb ]; then
  CONTAINER="${SAMBA_CONTAINER:-}"
  if [ -z "$CONTAINER" ]; then
    CONTAINER="$(docker ps --format '{{.Names}}' | grep -E '(^|[-_])samba-ad([-_]|$)' | head -1 || true)"
  fi
  if [ -z "$CONTAINER" ]; then
    echo "samba-ad kontejner nije pronađen (docker ps). Zadaj SAMBA_CONTAINER=<ime> pa ponovi." >&2
    exit 1
  fi
  exec docker exec -i "$CONTAINER" "/usr/local/bin/$(basename "$0")" "$@"
fi

REALM="${SAMBA_REALM:-SERVICEDESK.LOCAL}"
BASE="DC=$(echo "${REALM,,}" | sed 's/\./,DC=/g')"
MAIL_DOMAIN="${SEED_MAIL_DOMAIN:-servicedesk.local}"
PASSWORD="${SEED_USER_PASSWORD:-Test-Lozinka-2026!}"
BULK=0
if [ "${1:-}" = "--bulk" ]; then BULK="${2:-0}"; fi

ou() { samba-tool ou create "$1,${BASE}" >/dev/null 2>&1 && echo "OU  + $1" || echo "OU  = $1"; }

user() {
  # user <login> <ime> <prezime> <ou-relative> <company> <department>
  local login="$1" given="$2" sur="$3" ou_rel="$4" company="$5" dept="$6"
  if samba-tool user show "$login" >/dev/null 2>&1; then echo "USR = $login"; return; fi
  samba-tool user create "$login" "$PASSWORD" \
    --given-name="$given" --surname="$sur" \
    --mail-address="${login}@${MAIL_DOMAIN}" \
    --company="$company" --department="$dept" \
    --userou="$ou_rel" >/dev/null && echo "USR + $login ($ou_rel)"
}

group() { samba-tool group add "$1" --groupou="OU=Grupe" >/dev/null 2>&1 && echo "GRP + $1" || echo "GRP = $1"; }
member() { samba-tool group addmembers "$1" "$2" >/dev/null 2>&1 || true; }

computer() {
  # computer <ime> <ou-relative> <opis>
  local name="$1" ou_rel="$2" desc="$3"
  if samba-tool computer show "$name" >/dev/null 2>&1; then echo "PC  = $name"; return; fi
  samba-tool computer create "$name" --computerou="$ou_rel" --description="$desc" >/dev/null 2>&1 \
    && echo "PC  + $name ($ou_rel)" || echo "PC  ! $name"
}

# ── OU tree: domena → funkcionalni OU-ovi (kao na slici iz produkcije) ──
ou "OU=Grupe"
ou "OU=Korisnici"
ou "OU=Ostali Accounti"
ou "OU=Radne stanice"
for ed in "Podružnica Zenica" "Podružnica Sarajevo" "Podružnica Tuzla" "Podružnica Mostar" "Podružnica Bihać"; do
  ou "OU=${ed},OU=Korisnici"
done
ou "OU=Visoko,OU=Podružnica Zenica,OU=Korisnici"
ou "OU=Kakanj,OU=Podružnica Zenica,OU=Korisnici"
ou "OU=Ilidža,OU=Podružnica Sarajevo,OU=Korisnici"
ou "OU=Direkcija,OU=Korisnici"
ou "OU=IT,OU=Direkcija,OU=Korisnici"

# ── Servisni nalozi (Ostali Accounti) ──
# Bind nalog za help desk (read-only; Domain Users je dovoljno).
# Lozinka bind naloga se pri SVAKOM pokretanju sinhronizuje s
# SVC_BIND_PASSWORD iz okruženja kontejnera (Coolify env): objekti su
# idempotentni (postojeći se preskaču), ali lozinka se uvijek osvježava —
# promjena u env + redeploy + ./seed.sh ažurira lozinku bez ručnih komandi.
if ! samba-tool user show svc-helpdesk >/dev/null 2>&1; then
  samba-tool user create svc-helpdesk "${SVC_BIND_PASSWORD:-Bind-Lozinka-2026!}" \
    --userou="OU=Ostali Accounti" --description="Service Desk LDAPS bind" >/dev/null
  samba-tool user setexpiry svc-helpdesk --noexpiry >/dev/null
  echo "USR + svc-helpdesk (bind, Ostali Accounti)"
fi
samba-tool user setpassword svc-helpdesk --newpassword="${SVC_BIND_PASSWORD:-Bind-Lozinka-2026!}" >/dev/null 2>&1 \
  && echo "PWD = svc-helpdesk (prati SVC_BIND_PASSWORD)"
# Demo servisni nalog (kao u produkciji pod "Ostali Accounti").
if ! samba-tool user show svc.monitoring >/dev/null 2>&1; then
  samba-tool user create svc.monitoring "$PASSWORD" \
    --userou="OU=Ostali Accounti" --description="Demo servisni nalog" >/dev/null
  samba-tool user setexpiry svc.monitoring --noexpiry >/dev/null
  echo "USR + svc.monitoring (Ostali Accounti)"
fi

# ── Role groups for roleSource = ad_groups (u OU=Grupe) ──
group "HD-Administratori"
group "HD-Agenti"

# ── Users (names with č ć š ž đ on purpose) ──
user amar.hodzic     Amar     Hodžić     "OU=Visoko,OU=Podružnica Zenica,OU=Korisnici"  "Primjer d.o.o." "Podružnica Zenica"
user lejla.begic     Lejla    Begić      "OU=Visoko,OU=Podružnica Zenica,OU=Korisnici"  "Primjer d.o.o." "Podružnica Zenica"
user emir.kovacevic  Emir     Kovačević  "OU=Visoko,OU=Podružnica Zenica,OU=Korisnici"  "Primjer d.o.o." "Podružnica Zenica"
user selma.dzafic    Selma    Džafić     "OU=Kakanj,OU=Podružnica Zenica,OU=Korisnici"  "Primjer d.o.o." "Podružnica Zenica"
user haris.mujic     Haris    Mujić      "OU=Kakanj,OU=Podružnica Zenica,OU=Korisnici"  "Primjer d.o.o." "Podružnica Zenica"
user adna.causevic   Adna     Čaušević   "OU=Podružnica Zenica,OU=Korisnici"            "Primjer d.o.o." "Podružnica Zenica"
user tarik.salihovic Tarik    Salihović  "OU=Ilidža,OU=Podružnica Sarajevo,OU=Korisnici" "Primjer d.o.o." "Podružnica Sarajevo"
user amra.djulic     Amra     Đulić      "OU=Ilidža,OU=Podružnica Sarajevo,OU=Korisnici" "Primjer d.o.o." "Podružnica Sarajevo"
user kenan.zukic     Kenan    Zukić      "OU=Podružnica Sarajevo,OU=Korisnici"          "Primjer d.o.o." "Podružnica Sarajevo"
user nermin.sehic    Nermin   Šehić      "OU=Podružnica Tuzla,OU=Korisnici"             "Primjer d.o.o." "Podružnica Tuzla"
user maja.jurkovic   Maja     Jurković   "OU=Podružnica Mostar,OU=Korisnici"            "Primjer d.o.o." "Podružnica Mostar"
user edin.pasic      Edin     Pašić      "OU=Podružnica Bihać,OU=Korisnici"             "Primjer d.o.o." "Podružnica Bihać"
user dzenana.omerovic Dženana Omerović   "OU=IT,OU=Direkcija,OU=Korisnici"      "Primjer d.o.o." "Direkcija"
user mirza.ibrahimovic Mirza  Ibrahimović "OU=IT,OU=Direkcija,OU=Korisnici"     "Primjer d.o.o." "Direkcija"
user sanela.kurtovic Sanela   Kurtović   "OU=Direkcija,OU=Korisnici"            "Primjer d.o.o." "Direkcija"
for i in $(seq -w 1 15); do
  user "korisnik.visoko${i}" Korisnik "Visoko ${i}" "OU=Visoko,OU=Podružnica Zenica,OU=Korisnici" "Primjer d.o.o." "Podružnica Zenica"
done

member "HD-Administratori" dzenana.omerovic
member "HD-Agenti" mirza.ibrahimovic
member "HD-Agenti" amar.hodzic
member "HD-Agenti" tarik.salihovic

# ── Radne stanice (demo računari, kao na slici) ──
computer PC-VISOKO-01   "OU=Radne stanice" "Demo radna stanica — Visoko"
computer PC-ZENICA-01   "OU=Radne stanice" "Demo radna stanica — Zenica"
computer PC-SARAJEVO-01 "OU=Radne stanice" "Demo radna stanica — Sarajevo"

# ── Edge cases the dry-run must report ──
# 1) user without e-mail → exception NO_EMAIL
if ! samba-tool user show bez.maila >/dev/null 2>&1; then
  samba-tool user create bez.maila "$PASSWORD" --given-name=Bez --surname=Maila \
    --userou="OU=Visoko,OU=Podružnica Zenica,OU=Korisnici" >/dev/null && echo "USR + bez.maila (no mail)"
fi
# 2) disabled account → planned as deactivation / not created
user onemogucen.korisnik Onemogućen Korisnik "OU=Kakanj,OU=Podružnica Zenica,OU=Korisnici" "Primjer d.o.o." "Podružnica Zenica"
samba-tool user disable onemogucen.korisnik >/dev/null 2>&1 || true

# ── Optional bulk set (paging with pageSize 500, performance) ──
if [ "$BULK" -gt 0 ]; then
  ou "OU=Masovni,OU=Korisnici"
  for i in $(seq 1 "$BULK"); do
    login=$(printf "masovni.%05d" "$i")
    samba-tool user show "$login" >/dev/null 2>&1 && continue
    samba-tool user create "$login" "$PASSWORD" --given-name=Masovni --surname="$i" \
      --mail-address="${login}@${MAIL_DOMAIN}" --company="Primjer d.o.o." --department="Masovni" \
      --userou="OU=Masovni,OU=Korisnici" >/dev/null
    [ $((i % 100)) -eq 0 ] && echo "USR + ${i}/${BULK} bulk"
  done
fi

echo
echo "Stablo:"
echo "  ${BASE}"
echo "  ├── OU=Grupe                 (HD-Administratori, HD-Agenti)"
echo "  ├── OU=Korisnici             (org. jedinice: Direkcija, Podružnica …)"
echo "  ├── OU=Ostali Accounti       (svc-helpdesk, svc.monitoring)"
echo "  └── OU=Radne stanice         (PC-VISOKO-01, …)"
echo
echo "Base DN za korisnike:  OU=Korisnici,${BASE}"
echo "Base DN za grupe:      OU=Grupe,${BASE}"
echo "Bind DN:               CN=svc-helpdesk,OU=Ostali Accounti,${BASE}"
echo "Grupa ADMIN:           CN=HD-Administratori,OU=Grupe,${BASE}"
echo "Grupa AGENT:           CN=HD-Agenti,OU=Grupe,${BASE}"
