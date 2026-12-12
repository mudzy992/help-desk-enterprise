#!/bin/bash
# Samba AD DC — provizija domena, provjera konzistentnosti okruženja, izvoz CA.
# Pokreće se u samba-ad kontejneru (vidi Dockerfile).
set -eu

: "${SAMBA_REALM:=SERVICEDESK.LOCAL}"
: "${SAMBA_DOMAIN:=SERVICEDESK}"
: "${SAMBA_HOSTNAME:=dc1}"
: "${SAMBA_FQDN:=dc1.servicedesk.local}"
: "${SAMBA_ADMIN_PASSWORD:?SAMBA_ADMIN_PASSWORD must be set}"

SAMBA_DB="/var/lib/samba/private/sam.ldb"
SAMBA_CA="/var/lib/samba/private/tls/ca.pem"
EXPORT_DIR="/export"
EXPORT_CA="${EXPORT_DIR}/samba-ca.pem"

lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }

HOST_LOWER="$(lower "${SAMBA_HOSTNAME}")"
REALM_LOWER="$(lower "${SAMBA_REALM}")"
FQDN_LOWER="$(lower "${SAMBA_FQDN}")"
EXPECTED_FQDN="${HOST_LOWER}.${REALM_LOWER}"
BASE_DN="DC=$(printf '%s' "${REALM_LOWER}" | sed 's/\./,DC=/g')"

echo "[samba-ad] Starting Samba AD Domain Controller"
echo "[samba-ad] Realm: ${SAMBA_REALM}"
echo "[samba-ad] Domain (NetBIOS): ${SAMBA_DOMAIN}"
echo "[samba-ad] Hostname: ${SAMBA_HOSTNAME}"
echo "[samba-ad] FQDN: ${SAMBA_FQDN}"

# ── Konzistentnost: TLS certifikat DC-a nosi <hostname>.<realm>; DNS alias u
# docker-compose mreži (SAMBA_FQDN) i URL koji koristi helpdesk backend moraju
# biti upravo to ime, inače verifikacija certifikata pada bez jasne greške. ──
if [ "${FQDN_LOWER}" != "${EXPECTED_FQDN}" ]; then
    echo "[samba-ad] GREŠKA: SAMBA_FQDN='${SAMBA_FQDN}' nije u skladu s hostname+realm." >&2
    echo "[samba-ad]   Očekivano: ${EXPECTED_FQDN}" >&2
    echo "[samba-ad]   TLS certifikat DC-a nosi samo to ime; klijenti ga moraju verifikovati." >&2
    echo "[samba-ad]   Postavi (u .env / Coolify Environment):" >&2
    echo "[samba-ad]     SAMBA_HOSTNAME=${SAMBA_HOSTNAME}" >&2
    echo "[samba-ad]     SAMBA_REALM=${SAMBA_REALM}" >&2
    echo "[samba-ad]     SAMBA_FQDN=${EXPECTED_FQDN}" >&2
    exit 1
fi

if [ "${SAMBA_FQDN}" != "${FQDN_LOWER}" ]; then
    echo "[samba-ad] UPOZORENJE: SAMBA_FQDN sadrži velika slova. Docker DNS alias je" >&2
    echo "[samba-ad]   case-sensitive — koristi mala slova: ${EXPECTED_FQDN}" >&2
fi

if [ "${#SAMBA_DOMAIN}" -gt 15 ]; then
    echo "[samba-ad] GREŠKA: SAMBA_DOMAIN (NetBIOS) smije imati najviše 15 znakova (ima ${#SAMBA_DOMAIN})." >&2
    exit 1
fi

mkdir -p "${EXPORT_DIR}"

# ── Provizija domena ─────────────────────────────────────────────────────────
# Self-heal: sam.ldb bez TLS certifikata znači da je provizija ranije prekinuta
# (npr. redeploy usred prvog starta) — takvo stanje je neupotrebljivo za LDAPS,
# pa se čisti i provizionira ponovo (sadržaj testnog AD-a se u tom slučaju gubi).
NEED_PROVISION=0
if [ ! -f "${SAMBA_DB}" ]; then
    NEED_PROVISION=1
elif [ ! -s "${SAMBA_CA}" ] || [ ! -s /var/lib/samba/private/tls/cert.pem ] || [ ! -s /var/lib/samba/private/tls/key.pem ]; then
    echo "[samba-ad] UPOZORENJE: AD baza postoji, ali TLS certifikati nedostaju —"
    echo "[samba-ad]   provizija je ranije prekinuta (npr. redeploy usred prvog starta)."
    echo "[samba-ad]   Brišem nepotpuno stanje i provizioniram domen ponovo (sadržaj AD-a se gubi)."
    rm -rf /var/lib/samba/* /etc/samba/smb.conf
    NEED_PROVISION=1
fi

if [ "${NEED_PROVISION}" = "1" ]; then
    echo "[samba-ad] No complete AD database found."
    echo "[samba-ad] Provisioning domain ${SAMBA_REALM}..."

    samba-tool domain provision \
        --use-rfc2307 \
        --realm="${SAMBA_REALM}" \
        --domain="${SAMBA_DOMAIN}" \
        --server-role=dc \
        --dns-backend=SAMBA_INTERNAL \
        --host-name="${SAMBA_HOSTNAME}" \
        --adminpass="${SAMBA_ADMIN_PASSWORD}" \
        --option="tls enabled = yes" \
        --option="ldap server require strong auth = yes"

    echo "[samba-ad] Domain provisioning completed."
else
    echo "[samba-ad] Existing AD database detected."
    echo "[samba-ad] Skipping domain provisioning."

    # Ako se u okruženju promijenio realm nakon provizije, certifikat i DNS
    # zapisi stare domene više ne prate env — to se ne može ispraviti bez
    # brisanja volumena, pa odmah pada s jasnom porukom.
    EXISTING_REALM="$(testparm -s --parameter-name=realm /etc/samba/smb.conf 2>/dev/null | tail -1 | tr -d '[:space:]' || true)"
    if [ -n "${EXISTING_REALM}" ] && [ "$(lower "${EXISTING_REALM}")" != "${REALM_LOWER}" ]; then
        echo "[samba-ad] GREŠKA: baza je provizionirana za realm '${EXISTING_REALM}'," >&2
        echo "[samba-ad]   a okruženje traži '${SAMBA_REALM}'. Promjena realma zahtijeva" >&2
        echo "[samba-ad]   novu proviziju: pokreni ./reset.sh na serveru (ili docker compose" >&2
        echo "[samba-ad]   down -v) pa ponovni start — to briše samba-data/samba-etc." >&2
        exit 1
    fi
fi

# ── CA certifikat: provjera + izvoz za klijente (helpdesk backend, alati) ─────
echo "[samba-ad] Checking Samba CA certificate..."

if [ ! -s "${SAMBA_CA}" ]; then
    echo "[samba-ad] ERROR: Samba CA certificate not found: ${SAMBA_CA}"
    exit 1
fi

if ! openssl x509 -in "${SAMBA_CA}" -noout; then
    echo "[samba-ad] ERROR: Samba CA certificate is invalid."
    exit 1
fi

cp "${SAMBA_CA}" "${EXPORT_CA}"
chmod 644 "${EXPORT_CA}"

if [ ! -s "${EXPORT_CA}" ]; then
    echo "[samba-ad] ERROR: Failed to export Samba CA certificate."
    exit 1
fi

echo "[samba-ad] CA certificate successfully exported: ${EXPORT_CA}"
echo "[samba-ad] Server certificate:"
openssl x509 -in /var/lib/samba/private/tls/cert.pem -noout -subject -ext subjectAltName 2>/dev/null \
    | sed 's/^/[samba-ad]   /' || true

echo "[samba-ad] Starting Samba AD DC..."
echo "[samba-ad] Info:"
echo "[samba-ad]   LDAPS URL (mreža db_net): ldaps://${SAMBA_FQDN}:636"
echo "[samba-ad]   Base DN:    ${BASE_DN}"
echo "[samba-ad]   Bind DN:    CN=svc-helpdesk,OU=Ostali Accounti,${BASE_DN} (nakon seed.sh)"
echo "[samba-ad]   CA za klijente: ${EXPORT_CA} (volume samba-export)"

exec samba --interactive --no-process-group
