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
TLS_DIR="/var/lib/samba/private/tls"
SAMBA_CA="${TLS_DIR}/ca.pem"
EXPORT_DIR="/export"
EXPORT_CA="${EXPORT_DIR}/samba-ca.pem"

lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }

HOST_LOWER="$(lower "${SAMBA_HOSTNAME}")"
REALM_LOWER="$(lower "${SAMBA_REALM}")"
FQDN_LOWER="$(lower "${SAMBA_FQDN}")"
EXPECTED_FQDN="${HOST_LOWER}.${REALM_LOWER}"
BASE_DN="DC=$(printf '%s' "${REALM_LOWER}" | sed 's/\./,DC=/g')"
# Fiksni IP DC-a u db_net mreži (compose: ipv4_address) — u DNS zapisima smije
# biti SAMO ovaj (vidi DNS heal dolje); Coolify mrežni IP se ne smije registrirati.
SAMBA_IP="${SAMBA_IP:-172.22.0.10}"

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
# Self-heal: sam.ldb bez private/krb5.conf znači da je provizija prekinuta prije
# kraja (krb5.conf nastaje na samom kraju provizije) — takvo stanje se čisti i
# provizionira ponovo (sadržaj testnog AD-a se u tom slučaju gubi).
NEED_PROVISION=0
if [ ! -f "${SAMBA_DB}" ]; then
    NEED_PROVISION=1
elif [ ! -f /var/lib/samba/private/krb5.conf ]; then
    echo "[samba-ad] UPOZORENJE: AD baza postoji, ali provizija nije završena (nema krb5.conf) —"
    echo "[samba-ad]   vjerovatno je prekinuta (npr. redeploy usred prvog starta)."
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
        --host-ip="${SAMBA_IP}" \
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

# ── RPC dinamički portovi (domain join Windows mašina) ─────────────────────────────────
# Windows klijenti za domain join/RSAT koriste ncacn_ip_tcp RPC (netlogon/samr)
# na dinamičkim portovima — sužavamo ih na opseg koji kompozicija objavljuje
# (AD_RPC_PORT_RANGE) da se kroz docker-proxy ne otvara ~16k portova.
# Vidi README §12.
RPC_PORT_RANGE="${AD_RPC_PORT_RANGE:-49152-49252}"
if grep -qE '^[[:space:]]*rpc server dynamic port range[[:space:]]*=' /etc/samba/smb.conf; then
    sed -i -E "s|^[[:space:]]*rpc server dynamic port range[[:space:]]*=.*|rpc server dynamic port range = ${RPC_PORT_RANGE}|" /etc/samba/smb.conf
else
    sed -i "/^\[global\]/a rpc server dynamic port range = ${RPC_PORT_RANGE}" /etc/samba/smb.conf
fi

# ── DNS registracija: ukini A/AAAA/PTR linije u dns_update_list ─────────────────
# dns_update_list određuje šta samba_dnsupdate dinamički registruje; A/PTR
# linije nose $IP = SVI interfejsi kontejnera (uklj. Coolify mrežu 10.0.22.x)
# pa se za DC nagomilavaju stari/pogrešni A zapisi koje ništa ne briše.
# A zapise za DC sada postavljamo statički (DNS heal pri startu) — zato se
# ove linije komentarišu (idempotentno; SRV/NS/CNAME ostaju — ciljaju imena).
DNS_UPDATE_LIST=/var/lib/samba/private/dns_update_list
if [ -f "${DNS_UPDATE_LIST}" ]; then
    sed -i -E 's/^([[:space:]]*)(a|aaaa|ptr)([[:space:]])/\1# [dns-heal] \2\3/I' "${DNS_UPDATE_LIST}"
fi

# ── TLS certifikati ──────────────────────────────────────────────────────────
# Samba pri proviziji kreira SAMO private/tls direktorij — certifikate ne
# generiše, pa ih pravimo ovdje: self-signed CA + server cert potpisan od CA.
# Putanje tls/ca.pem|cert.pem|key.pem su Samba defaulti (relativno uz private
# dir) i smb.conf ih ne mora navoditi. SAN pokriva FQDN (DNS alias), hostname,
# localhost i 127.0.0.1 (tunel/alati).
if [ ! -s "${SAMBA_CA}" ] || [ ! -s "${TLS_DIR}/cert.pem" ] || [ ! -s "${TLS_DIR}/key.pem" ]; then
    echo "[samba-ad] TLS certifikati ne postoje — generišem self-signed CA + server cert..."
    mkdir -p "${TLS_DIR}"
    openssl genrsa -out "${TLS_DIR}/ca.key" 2048
    openssl req -x509 -new -nodes -key "${TLS_DIR}/ca.key" -sha256 -days 3650 \
        -subj "/CN=${EXPECTED_FQDN} CA" \
        -addext "basicConstraints=critical,CA:TRUE" \
        -addext "keyUsage=critical,keyCertSign,cRLSign" \
        -out "${TLS_DIR}/ca.pem"
    openssl genrsa -out "${TLS_DIR}/key.pem" 2048
    openssl req -new -key "${TLS_DIR}/key.pem" -subj "/CN=${EXPECTED_FQDN}" -out "${TLS_DIR}/cert.csr"
    cat > /tmp/tls-san.cnf <<EOF
[server_cert]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:${EXPECTED_FQDN},DNS:${HOST_LOWER},DNS:localhost,IP:127.0.0.1
EOF
    openssl x509 -req -in "${TLS_DIR}/cert.csr" -CA "${SAMBA_CA}" -CAkey "${TLS_DIR}/ca.key" \
        -CAcreateserial -days 3650 -sha256 \
        -extfile /tmp/tls-san.cnf -extensions server_cert -out "${TLS_DIR}/cert.pem"
    rm -f "${TLS_DIR}/cert.csr" /tmp/tls-san.cnf
    chmod 600 "${TLS_DIR}/key.pem" "${TLS_DIR}/ca.key"
    chmod 644 "${SAMBA_CA}" "${TLS_DIR}/cert.pem"
    echo "[samba-ad] TLS certifikati generisani (3650 dana, SAN: ${EXPECTED_FQDN}, ${HOST_LOWER}, localhost, 127.0.0.1)."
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

# ── DNS heal: ispravni A zapisi za DC pri svakom startu ─────────────────────────
# Čisti SVE A zapise za dc1 i zonu (@) koji nisu SAMBA_IP (stari Coolify/db_net
# IP-ovi iz prošlih deployeva) i dodaje SAMBA_IP ako nedostaje. Pokreće se u
# pozadini jer traži pokrenut Sambu; do 5 minuta čeka da DNS proradi.
(
    ZONE="${REALM_LOWER}"
    DCNAME="${HOST_LOWER}"
    U="administrator%${SAMBA_ADMIN_PASSWORD}"
    list_a() { samba-tool dns query 127.0.0.1 "${ZONE}" "$1" A -U "${U}" 2>/dev/null | awk '/[Aa]: /{print $2}'; }
    for i in $(seq 1 60); do
        if samba-tool dns query 127.0.0.1 "${ZONE}" "@" SOA -U "${U}" >/dev/null 2>&1; then
            for NAME in "${DCNAME}" "@"; do
                for IP in $(list_a "${NAME}"); do
                    if [ "${IP}" != "${SAMBA_IP}" ]; then
                        samba-tool dns delete 127.0.0.1 "${ZONE}" "${NAME}" A "${IP}" -U "${U}" >/dev/null 2>&1 \
                            && echo "[samba-ad] DNS heal: obrisan ${NAME} A ${IP}"
                    fi
                done
                if ! list_a "${NAME}" | grep -qx "${SAMBA_IP}"; then
                    samba-tool dns add 127.0.0.1 "${ZONE}" "${NAME}" A "${SAMBA_IP}" -U "${U}" >/dev/null 2>&1 \
                        && echo "[samba-ad] DNS heal: dodan ${NAME} A ${SAMBA_IP}"
                fi
            done
            echo "[samba-ad] DNS heal: A zapisi za ${DCNAME}/@ = ${SAMBA_IP} (zona ${ZONE})"
            break
        fi
        sleep 5
    done
) &

exec samba --interactive --no-process-group
