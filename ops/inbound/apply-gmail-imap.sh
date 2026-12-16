#!/usr/bin/env bash
# Paket 2.3: dolazna pošta preko Gmail IMAP-a (isti nalog i app password kao SMTP).
# Pokretanje iz bilo kojeg direktorija u repo checkoutu:
#   OPS_TARGET_ENVIRONMENT=staging bash ops/inbound/apply-gmail-imap.sh
# Prvi prolaz je samo preview. Nakon provjere targeta, ponovi sa:
#   OPS_TARGET_ENVIRONMENT=staging OPS_OPERATOR=admin@firma.ba \
#     OPS_CONFIRM='apply-settings@staging:<fingerprint>' bash ops/inbound/apply-gmail-imap.sh
# Za production apply dodatno eksplicitno postavi OPS_ALLOW_PRODUCTION=true.
# Skripta pita adresu i app password (ne ispisuje ga); password vrijednost ide
# samo u JSON na stdin operativnog CLI-ja, nikad u argv/shell history/audit metadata.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${OPS_TARGET_ENVIRONMENT:?Postavi OPS_TARGET_ENVIRONMENT=development|staging|production}"

read -r -p "Gmail adresa (ista kao SMTP korisnik): " address
read -r -s -p "App password (16 znakova, razmaci su dozvoljeni): " password; echo
password="${password// /}"
[ ${#password} -eq 16 ] || { echo "App password treba imati 16 znakova (bez razmaka)." >&2; exit 1; }
json=$(ADDRESS="$address" PASSWORD="$password" python3 - <<'PY'
import json, os
a = os.environ["ADDRESS"].strip().lower()
print(json.dumps({
  "private.inbound.provider": "imap",
  "private.inbound.address": a,
  "private.inbound.imap.host": "imap.gmail.com",
  "private.inbound.imap.port": 993,
  "private.inbound.imap.tls": True,
  "private.inbound.imap.username": a,
  "private.inbound.imap.password": os.environ["PASSWORD"],
  "private.inbound.imap.authMethod": "password",
  "private.inbound.requireAuthPass": True,
}))
PY
)
unset password

# Always show the reviewed plan first. The CLI prints only setting keys, target
# coordinates/fingerprint, and the exact confirmation phrase; never values.
printf '%s' "$json" | OPS_TARGET_ENVIRONMENT="$OPS_TARGET_ENVIRONMENT" \
  "$ROOT/ops/run-cli.sh" apply-settings --dry-run

if [ -z "${OPS_CONFIRM:-}" ]; then
  echo "Preview only; nothing was written. Re-enter the app password and set OPS_CONFIRM to the exact phrase above to apply."
  exit 0
fi
if [ -z "${OPS_OPERATOR:-}" ]; then
  echo "OPS_OPERATOR must be an active admin email before apply." >&2
  exit 2
fi

apply_flags=(--apply --reason "Paket 2.3 Gmail IMAP" --operator "$OPS_OPERATOR" --confirm "$OPS_CONFIRM")
if [ "$OPS_TARGET_ENVIRONMENT" = "production" ]; then
  [ "${OPS_ALLOW_PRODUCTION:-}" = "true" ] || {
    echo "Production write refused: set OPS_ALLOW_PRODUCTION=true only for an approved maintenance window." >&2
    exit 2
  }
  apply_flags+=(--allow-production)
fi

printf '%s' "$json" | OPS_TARGET_ENVIRONMENT="$OPS_TARGET_ENVIRONMENT" \
  "$ROOT/ops/run-cli.sh" apply-settings "${apply_flags[@]}"
echo "Gotovo. Provjeri u aplikaciji: Testiraj konekciju, zatim uključi private.inbound.enabled."
