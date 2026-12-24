#!/bin/sh
# Run one reviewed maintenance CLI from the dedicated, non-root operator image.
# Never docker-exec operational tooling inside the API/worker runtime image.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

name="${1:-}"
[ -n "$name" ] || {
  echo "Usage: OPS_TARGET_ENVIRONMENT=development|staging|production CLI_OPERATOR=<admin-email> $0 <command> [args...]" >&2
  exit 2
}
shift

case "$name" in
  apply-settings|assets-directory-sync|assets-import|assets-seed-demo|change-log-integrity|change-log-retention|classify-service-form-patterns|config-package|config-version-snapshots|install-rerun|privacy-replay|replay-privileged-audit|rekey-asset-licenses|report-role-assignment-anomalies|reset-mfa|seed-default-role-permissions|secrets|settings-secret-inventory)
    ;;
  ensure-e2e-actors)
    echo "ensure-e2e-actors is runner-only and requires the API-attested disposable target; use the opt-in CI path." >&2
    exit 2
    ;;
  worker-health)
    echo "worker-health remains in the worker runtime; use docker exec only for this read-only health probe." >&2
    exit 2
    ;;
  *)
    echo "Unknown or non-operational CLI: $name" >&2
    exit 2
    ;;
esac

target="${OPS_TARGET_ENVIRONMENT:-}"
case "$target" in
  development|staging|production)
    ;;
  *)
    echo "OPS_TARGET_ENVIRONMENT must be explicitly set to development, staging, or production." >&2
    exit 2
    ;;
esac

for argument in "$@"; do
  case "$argument" in
    --environment|--environment=*)
      echo "Do not pass --environment through this wrapper; OPS_TARGET_ENVIRONMENT supplies the single explicit target." >&2
      exit 2
      ;;
  esac
done

# The target environment and NODE_ENV are explicit for this one-shot container.
# The CLI also compares --environment to DEPLOYMENT_ENV injected from Compose.
# The secrets CLI parses its subcommand from argv[0]. Keep that positional
# argument first, then insert --environment for database-backed operations.
# Secret material generation/pinning is a local artifact operation and has no
# database target flag; the wrapper still requires a declared target consistently.
if [ "$name" = "secrets" ]; then
  subcommand="${1:-}"
  case "$subcommand" in
    pins|webhook-secret)
      exec env \
        CLI_ENVIRONMENT="$target" \
        CLI_NODE_ENV="$target" \
        CLI_OPERATOR="${OPS_OPERATOR:-${CLI_OPERATOR:-}}" \
        docker compose --profile ops run --build --rm --no-deps -i -T operator \
        "dist/src/cli/$name.js" "$@"
      ;;
    status|reencrypt-mfa|reencrypt-settings)
      shift
      exec env \
        CLI_ENVIRONMENT="$target" \
        CLI_NODE_ENV="$target" \
        CLI_OPERATOR="${OPS_OPERATOR:-${CLI_OPERATOR:-}}" \
        docker compose --profile ops run --build --rm --no-deps -i -T operator \
        "dist/src/cli/$name.js" "$subcommand" --environment "$target" "$@"
      ;;
    *)
      echo "Usage: $0 secrets <status|pins|reencrypt-mfa|reencrypt-settings|webhook-secret> [args...]" >&2
      exit 2
      ;;
  esac
fi

# These commands parse an operation name from argv[0] before their flags. Insert
# the environment after that positional operation rather than making it the command.
case "$name" in
  change-log-integrity|change-log-retention|config-package|config-version-snapshots)
    subcommand="${1:-}"
    [ -n "$subcommand" ] || {
      echo "A subcommand is required for $name; see its CLI usage." >&2
      exit 2
    }
    shift
    exec env \
      CLI_ENVIRONMENT="$target" \
      CLI_NODE_ENV="$target" \
      CLI_OPERATOR="${OPS_OPERATOR:-${CLI_OPERATOR:-}}" \
      docker compose --profile ops run --build --rm --no-deps -i -T operator \
      "dist/src/cli/$name.js" "$subcommand" --environment "$target" "$@"
    ;;
esac

exec env \
  CLI_ENVIRONMENT="$target" \
  CLI_NODE_ENV="$target" \
  CLI_OPERATOR="${OPS_OPERATOR:-${CLI_OPERATOR:-}}" \
  docker compose --profile ops run --build --rm --no-deps -i -T operator \
  "dist/src/cli/$name.js" --environment "$target" "$@"
