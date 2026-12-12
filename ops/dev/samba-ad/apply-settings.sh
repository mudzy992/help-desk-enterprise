#!/usr/bin/env bash
# Paket 1.8 — upisuje sve postavke za testni AD odjednom (umjesto ručno u UI).
# Pokreće se na serveru iz ops/dev/samba-ad/:
#
#   ./apply-settings.sh                    # auto-detekcija backend kontejnera
#   ./apply-settings.sh --dry-run          # samo validacija, ništa se ne upisuje
#   BACKEND_CONTAINER=<ime> ./apply-settings.sh
#   ROLE_SOURCE=ad_groups OU_STRATEGY=by_company_department STRATEGY=scheduled ./apply-settings.sh
#
# Lozinka za bind se čita iz .env (SVC_BIND_PASSWORD) i ne ispisuje se.
set -euo pipefail
cd "$(dirname "$0")"
for arg in "$@"; do
  [ "$arg" = "--dry-run" ] || { echo "Nepoznat argument: $arg (dozvoljeno samo --dry-run; scenariji idu kroz ./scenario.sh)"; exit 2; }
done

[ -f .env ] || { echo "Nema .env (cp .env.example .env)"; exit 1; }
env_val() { grep -E "^$1=" .env | head -1 | cut -d= -f2-; }
SVC_BIND_PASSWORD="$(env_val SVC_BIND_PASSWORD)"
REALM="$(env_val SAMBA_REALM)"
REALM="${REALM:-TEST.EXAMPLE.LAB}"
HOSTNAME_VAL="$(env_val SAMBA_HOSTNAME)"
HOSTNAME_VAL="${HOSTNAME_VAL:-dc1}"
FQDN_VAL="$(env_val SAMBA_FQDN)"
BASE_DN_VAL="$(env_val LDAP_BASE_DN)"
[ -n "$SVC_BIND_PASSWORD" ] || { echo "SVC_BIND_PASSWORD nije postavljen u .env"; exit 1; }

# DC=test,DC=example,DC=lab — iz LDAP_BASE_DN (ako je postavljen) ili iz realma.
if [ -n "$BASE_DN_VAL" ]; then
  BASE_DN="$BASE_DN_VAL"
else
  BASE_DN="$(echo "$REALM" | tr 'A-Z' 'a-z' | sed 's/^/DC=/; s/\./,DC=/g')"
fi
# LDAPS URL: SAMBA_FQDN (ako je postavljen) ili <hostname>.<realm> — isto ime
# nosi TLS certifikat DC-a i DNS alias u docker-compose mreži.
if [ -n "$FQDN_VAL" ]; then
  HOST="$FQDN_VAL"
else
  HOST="${HOSTNAME_VAL}.$(echo "$REALM" | tr 'A-Z' 'a-z')"
fi

ROLE_SOURCE="${ROLE_SOURCE:-local_db}"
OU_STRATEGY="${OU_STRATEGY:-by_dn_ou_path}"
STRATEGY="${STRATEGY:-manual_only}"
SCHEDULE_CRON="${SCHEDULE_CRON:-*/20 * * * *}"
COOLDOWN="${COOLDOWN:-0}"

if [ -z "${BACKEND_CONTAINER:-}" ]; then
  # Imena kontejnera: lokalno `backend-*`, ispod Coolify-ja `<projekt>-backend-<n>`.
  BACKEND_CONTAINER="$(docker ps --format '{{.Names}}' | grep -E '(^|-)backend(-[0-9]+)?$' | head -1 || true)"
fi
[ -n "$BACKEND_CONTAINER" ] || {
  echo "Backend kontejner nije pronađen. Pogledaj 'docker ps' i pokreni: BACKEND_CONTAINER=<ime> $0"
  exit 1
}
echo "Backend kontejner: $BACKEND_CONTAINER"

json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

cat <<JSON | docker exec -i "$BACKEND_CONTAINER" node dist/src/cli/apply-settings.js \
  --reason "Paket 1.8 — testni AD (apply-settings.sh)" "$@"
{
  "private.auth.adLdapsUrlsCsv": "ldaps://$HOST:636",
  "private.auth.adBindDn": "CN=svc-helpdesk,OU=Servisni,OU=HelpDesk,$BASE_DN",
  "private.auth.adBindPassword": "$(json_escape "$SVC_BIND_PASSWORD")",
  "private.auth.adRead.enabled": true,
  "private.auth.adRead.source": "ldaps",
  "private.auth.adRead.usersBaseDn": "OU=Korisnici,$BASE_DN",
  "private.auth.adRead.groupsBaseDn": "OU=Grupe,OU=HelpDesk,$BASE_DN",
  "private.auth.ouMappingStrategy": "$OU_STRATEGY",
  "private.auth.roleSource": "$ROLE_SOURCE",
  "private.auth.adRoleGroupDnAdmin": "CN=HD-Administratori,OU=Grupe,OU=HelpDesk,$BASE_DN",
  "private.auth.adRoleGroupDnAgent": "CN=HD-Agenti,OU=Grupe,OU=HelpDesk,$BASE_DN",
  "private.auth.adRead.maxDeactivationPercent": 10,
  "private.auth.adRead.syncCooldownMinutes": $COOLDOWN,
  "private.auth.adRead.strategy": "$STRATEGY",
  "private.auth.adRead.scheduleCron": "$SCHEDULE_CRON"
}
JSON
