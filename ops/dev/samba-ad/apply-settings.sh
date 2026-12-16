#!/usr/bin/env bash
# Paket 1.8 — postavke za testni AD (vrijednosti se upisuju jednim apply-settings pozivom).
# Pokreće se iz klona na serveru uz Compose vezu na disposable development stack:
#   OPS_TARGET_ENVIRONMENT=development ./apply-settings.sh --dry-run
# Prvo pregledaj target i plan. Za apply ponovi sa:
#   OPS_TARGET_ENVIRONMENT=development OPS_OPERATOR=admin@firma.ba \
#     OPS_CONFIRM='apply-settings@development:<fingerprint>' ./apply-settings.sh --apply
# `SVC_BIND_PASSWORD` se čita iz lokalnog `.env` i payload šalje samo na stdin.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$SCRIPT_DIR"
: "${OPS_TARGET_ENVIRONMENT:?Postavi OPS_TARGET_ENVIRONMENT=development}"
[ "$OPS_TARGET_ENVIRONMENT" != "production" ] || { echo "Samba AD fixture is not for production." >&2; exit 2; }

APPLY=false
DRY_RUN=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) [ "$APPLY" = false ] || { echo "--dry-run conflicts with --apply" >&2; exit 2; }; DRY_RUN=true ;;
    --apply) [ "$DRY_RUN" = false ] || { echo "--apply conflicts with --dry-run" >&2; exit 2; }; APPLY=true ;;
    *) echo "Nepoznat argument: $arg (dozvoljeno --dry-run ili --apply)" >&2; exit 2 ;;
  esac
done

[ -f .env ] || { echo "Nema .env (cp .env.example .env)"; exit 1; }
env_val() { grep -E "^$1=" .env | head -1 | cut -d= -f2-; }
SVC_BIND_PASSWORD="$(env_val SVC_BIND_PASSWORD)"
REALM="$(env_val SAMBA_REALM)"
REALM="${REALM:-SERVICEDESK.LOCAL}"
HOSTNAME_VAL="$(env_val SAMBA_HOSTNAME)"
HOSTNAME_VAL="${HOSTNAME_VAL:-dc1}"
FQDN_VAL="$(env_val SAMBA_FQDN)"
BASE_DN_VAL="$(env_val LDAP_BASE_DN)"
[ -n "$SVC_BIND_PASSWORD" ] || { echo "SVC_BIND_PASSWORD nije postavljen u .env"; exit 1; }

if [ -n "$BASE_DN_VAL" ]; then
  BASE_DN="$BASE_DN_VAL"
else
  BASE_DN="$(echo "$REALM" | tr 'A-Z' 'a-z' | sed 's/^/DC=/; s/\./,DC=/g')"
fi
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
json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

payload=$(cat <<JSON
{
  "private.auth.adLdapsUrlsCsv": "ldaps://$HOST:636",
  "private.auth.adBindDn": "CN=svc-helpdesk,OU=Ostali Accounti,$BASE_DN",
  "private.auth.adBindPassword": "$(json_escape "$SVC_BIND_PASSWORD")",
  "private.auth.adRead.enabled": true,
  "private.auth.adRead.source": "ldaps",
  "private.auth.adRead.usersBaseDn": "OU=Korisnici,$BASE_DN",
  "private.auth.adRead.groupsBaseDn": "OU=Grupe,$BASE_DN",
  "private.auth.ouMappingStrategy": "$OU_STRATEGY",
  "private.auth.roleSource": "$ROLE_SOURCE",
  "private.auth.adRoleGroupDnAdmin": "CN=HD-Administratori,OU=Grupe,$BASE_DN",
  "private.auth.adRoleGroupDnAgent": "CN=HD-Agenti,OU=Grupe,$BASE_DN",
  "private.auth.adRead.maxDeactivationPercent": 10,
  "private.auth.adRead.syncCooldownMinutes": $COOLDOWN,
  "private.auth.adRead.strategy": "$STRATEGY",
  "private.auth.adRead.scheduleCron": "$SCHEDULE_CRON"
}
JSON
)
unset SVC_BIND_PASSWORD

printf '%s' "$payload" | OPS_TARGET_ENVIRONMENT="$OPS_TARGET_ENVIRONMENT" \
  "$REPO_ROOT/ops/run-cli.sh" apply-settings --dry-run
if [ "$APPLY" != true ]; then
  echo "Preview only; nothing was written."
  exit 0
fi
[ -n "${OPS_OPERATOR:-}" ] || { echo "OPS_OPERATOR must be an active admin email before apply." >&2; exit 2; }
[ -n "${OPS_CONFIRM:-}" ] || { echo "Set OPS_CONFIRM to the exact target-bound phrase printed above; no write was attempted." >&2; exit 2; }
set -- --apply --reason "Paket 1.8 — testni AD (apply-settings.sh)" --operator "$OPS_OPERATOR" --confirm "$OPS_CONFIRM"
printf '%s' "$payload" | OPS_TARGET_ENVIRONMENT="$OPS_TARGET_ENVIRONMENT" \
  "$REPO_ROOT/ops/run-cli.sh" apply-settings "$@"
