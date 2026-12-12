#!/bin/bash
# Inicijalizacija LAM (LDAP Account Manager) kontejnera za testni Samba AD.
#
# Zašto postoji: upstream start.sh radi `sed` nad /var/lib/ldap-account-manager/config/config.cfg
# bez provjere postojanja — na svježem (ili nepotpunom) volumenu pada s
#   sed: can't read .../config.cfg: No such file or directory
# Osim toga, upstream na prvom startu kopira unix.sample.conf (inetOrgPerson/posix
# moduli), što NIJE odgovarajući profil za Active Directory. Ova skripta:
#   1. kreira config.cfg iz uzorka (ili ugrađenog šablona) ako nedostaje;
#   2. kreira lam.conf iz ugrađenog AD (windowsUser/windowsGroup) šablona ako
#      nedostaje ili ako je postojeći unix profil (migracija bez brisanja volumena);
#   3. pokreće upstream start.sh koji iz env varijali popunjava ServerURL,
#      Admins, treeViewSuffix, suffix_user/suffix_group i lozinke.
set -eu

CONF_DIR="/var/lib/ldap-account-manager/config"
TEMPLATE_DIR="/usr/local/share/lam-templates"

log() { echo "[lam-init] $*"; }

# ── 0. dangling symlinkovi ────────────────────────────────────────────────────
# U volumenu (iz baznog imagea) zna ostati npr. config.cfg → nepostojeći cilj;
# `cp` tada odbija pisati ("not writing through dangling symlink"). Ukloni ih.
for f in config.cfg lam.conf; do
    if [ -L "${CONF_DIR}/${f}" ] && [ ! -e "${CONF_DIR}/${f}" ]; then
        rm -f "${CONF_DIR}/${f}"
        log "uklonjen beskoristan symlink: ${f}"
    fi
done

# ── 1. config.cfg ─────────────────────────────────────────────────────────────
if [ ! -f "${CONF_DIR}/config.cfg" ]; then
    if [ -f "${CONF_DIR}/config.cfg.sample" ]; then
        cp "${CONF_DIR}/config.cfg.sample" "${CONF_DIR}/config.cfg"
    else
        cp "${TEMPLATE_DIR}/config.cfg" "${CONF_DIR}/config.cfg"
    fi
    log "kreiran config.cfg (nedostajao je u volumenu)"
fi

# ── 2. lam.conf — Active Directory profil ────────────────────────────────────
needs_ad_profile=0
if [ ! -f "${CONF_DIR}/lam.conf" ]; then
    needs_ad_profile=1
    log "lam.conf ne postoji → kreiram iz AD šablona"
elif grep -q '"modules_user": "inetOrgPerson' "${CONF_DIR}/lam.conf" 2>/dev/null \
    || grep -q '"modules_user": "posixAccount' "${CONF_DIR}/lam.conf" 2>/dev/null; then
    needs_ad_profile=1
    log "postojeći lam.conf je unix profil → zamjenjujem AD (windowsUser/windowsGroup) profilom"
fi

if [ "${needs_ad_profile}" = "1" ]; then
    cp "${TEMPLATE_DIR}/lam.conf" "${CONF_DIR}/lam.conf"
    # "Domains" dropdown u windowsUser modulu → DNS domena iz okruženja.
    sed -i "s|\"windowsUser_domains\": \[[^]]*\]|\"windowsUser_domains\": [\"${LDAP_DOMAIN:-servicedesk.local}\"]|" \
        "${CONF_DIR}/lam.conf"
    sed -i "s|\"timeZone\": \"[^\"]*\"|\"timeZone\": \"${TZ:-Europe\/Sarajevo}\"|" \
        "${CONF_DIR}/lam.conf"
    # Default lokacija za nove računare → OU=Radne stanice (start.sh ne dira suffix_host).
    sed -i "s|\"suffix_host\": \"[^\"]*\"|\"suffix_host\": \"OU=Radne stanice,${LDAP_BASE_DN:-dc=servicedesk,dc=local}\"|" \
        "${CONF_DIR}/lam.conf"
    log "lam.conf postavljen (Active Directory profil, domena ${LDAP_DOMAIN:-servicedesk.local})"
fi

# ── 3. dozvole (volumen može nositi root vlasništvo iz builda) ────────────────
chown www-data:www-data "${CONF_DIR}/config.cfg" "${CONF_DIR}/lam.conf" 2>/dev/null || true
chmod 600 "${CONF_DIR}/config.cfg" "${CONF_DIR}/lam.conf" 2>/dev/null || true

exec /usr/local/bin/start.sh
