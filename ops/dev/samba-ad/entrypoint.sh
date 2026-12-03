
#!/bin/bash

set -Eeuo pipefail

: "${SAMBA_REALM:=TEST.EXAMPLE.LAB}"
: "${SAMBA_DOMAIN:=TESTEXAMPLE}"
: "${SAMBA_ADMIN_PASSWORD:?SAMBA_ADMIN_PASSWORD must be set}"
: "${SAMBA_HOSTNAME:=dc1}"

SAMBA_DB="/var/lib/samba/private/sam.ldb"
SAMBA_CA="/var/lib/samba/private/tls/ca.pem"
EXPORT_DIR="/export"
EXPORT_CA="${EXPORT_DIR}/samba-ca.pem"

echo "[samba-ad] Starting Samba AD Domain Controller"
echo "[samba-ad] Realm: ${SAMBA_REALM}"
echo "[samba-ad] Domain: ${SAMBA_DOMAIN}"
echo "[samba-ad] Hostname: ${SAMBA_HOSTNAME}"

mkdir -p "${EXPORT_DIR}"

if [ ! -f "${SAMBA_DB}" ]; then
    echo "[samba-ad] No existing AD database found."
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
fi

echo "[samba-ad] Checking Samba CA certificate..."

if [ ! -s "${SAMBA_CA}" ]; then
    echo "[samba-ad] ERROR: Samba CA certificate not found:"
    echo "[samba-ad] ${SAMBA_CA}"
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

echo "[samba-ad] CA certificate successfully exported:"
echo "[samba-ad] ${EXPORT_CA}"

echo "[samba-ad] Starting Samba AD DC..."

exec samba --interactive --no-process-group
