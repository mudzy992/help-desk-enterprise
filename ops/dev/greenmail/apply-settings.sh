#!/usr/bin/env sh
# Paket 2.3: GreenMail test settings (IMAP bez TLS-a, bez DMARC provjere).
# Run from a repo checkout with Compose connected to the disposable development stack:
#   OPS_TARGET_ENVIRONMENT=development sh ops/dev/greenmail/apply-settings.sh
# First pass previews only. To apply, repeat with OPS_OPERATOR and the exact
# OPS_CONFIRM phrase from the preview. This script refuses production targets.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
: "${OPS_TARGET_ENVIRONMENT:?Postavi OPS_TARGET_ENVIRONMENT=development}"
[ "$OPS_TARGET_ENVIRONMENT" != "production" ] || { echo "GreenMail fixture is not for production." >&2; exit 2; }

payload=$(cat <<'JSON'
{
  "private.inbound.enabled": true,
  "private.inbound.provider": "imap",
  "private.inbound.address": "helpdesk@example.com",
  "private.inbound.pollSeconds": 30,
  "private.inbound.imap.host": "greenmail.test",
  "private.inbound.imap.port": 3143,
  "private.inbound.imap.tls": false,
  "private.inbound.imap.username": "helpdesk@example.com",
  "private.inbound.imap.password": "helpdesk-test",
  "private.inbound.imap.authMethod": "password",
  "private.inbound.requireAuthPass": false
}
JSON
)
printf '%s' "$payload" | OPS_TARGET_ENVIRONMENT="$OPS_TARGET_ENVIRONMENT" \
  "$ROOT/ops/run-cli.sh" apply-settings --dry-run
if [ -z "${OPS_CONFIRM:-}" ]; then
  echo "Preview only; nothing was written. Repeat with OPS_OPERATOR and the exact phrase above to apply."
  exit 0
fi
[ -n "${OPS_OPERATOR:-}" ] || { echo "OPS_OPERATOR must be an active admin email." >&2; exit 2; }
set -- --apply --reason "Paket 2.3 GreenMail test" --operator "$OPS_OPERATOR" --confirm "$OPS_CONFIRM"
printf '%s' "$payload" | OPS_TARGET_ENVIRONMENT="$OPS_TARGET_ENVIRONMENT" \
  "$ROOT/ops/run-cli.sh" apply-settings "$@"
