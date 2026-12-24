#!/bin/sh
set -eu

image="${1:-help-desk-backend:safety-net}"

docker run --rm "$image" node -e '
  const { engines } = require("./package.json");
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = engines?.node === ">=22.12.0 <23" && major === 22 && minor >= 12;
  if (!supported) {
    console.error(`Production image requires Node ${engines?.node ?? "<missing>"}; image is running ${process.version}.`);
    process.exit(1);
  }
  console.log(`Production image Node ${process.version} satisfies backend engines.node ${engines.node}.`);
'

volume="backend-safety-net-$$"
container=""
cleanup() {
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  docker volume rm "$volume" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker volume create "$volume" >/dev/null

metadata="$(docker image inspect "$image" --format '{{.Config.User}}|{{.Config.StopSignal}}')"
if [ "$metadata" != "node|SIGTERM" ]; then
  echo "unexpected image metadata: $metadata (expected node|SIGTERM)" >&2
  exit 1
fi

docker run --rm \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m,mode=1777 \
  --mount "type=volume,source=$volume,target=/usr/app/uploads" \
  "$image" sh -eu -c '
    test "$(id -u)" -ne 0
    test "$(id -g)" -ne 0
    test ! -e node_modules/@nestjs/cli
    test ! -e node_modules/typescript
    test ! -e node_modules/prisma
    ! command -v npm >/dev/null 2>&1
    ! command -v npx >/dev/null 2>&1
    test ! -e prisma
    test ! -e src
    test -f dist/src/cli/worker-health.js
    test "$(find dist/src/cli -type f | wc -l)" -eq 1
    for cli in apply-settings assets-directory-sync assets-import assets-seed-demo change-log-integrity change-log-retention classify-service-form-patterns config-package config-version-snapshots ensure-e2e-actors install-rerun privacy-replay replay-privileged-audit rekey-asset-licenses report-role-assignment-anomalies reset-mfa seed-default-role-permissions secrets settings-secret-inventory; do
      test ! -e "dist/src/cli/$cli.js"
    done
    node -e "const scripts=JSON.parse(require(/node:fs/.source).readFileSync(/package.json/.source,/utf8/.source)).scripts||{};const operational=Object.keys(scripts).filter(n=>n.startsWith(/cli:/.source)||/^authz:assignments:report$/.test(n)||/^service-forms:patterns:audit$/.test(n));const bootstrap=Object.keys(scripts);if(operational.length!==0)process.exit(1);if(!bootstrap.some(n=>/^db:seed$/.test(n))||!bootstrap.some(n=>/^db:init$/.test(n)))process.exit(1)"
    test -f dist/src/seed-database.js
    touch /tmp/safety-net
    touch "$UPLOAD_ROOT/safety-net"
    test -f "$UPLOAD_ROOT/safety-net"
    if touch /usr/app/root-filesystem-must-stay-read-only 2>/dev/null; then
      echo "root filesystem unexpectedly writable" >&2
      exit 1
    fi
  '

container="$(docker run -d --name "backend-signal-$$" "$image" node -e "process.on('SIGTERM',()=>process.exit(0)); console.log('signal-ready'); setInterval(()=>undefined,1000)")"
ready=0
for _attempt in 1 2 3 4 5 6 7 8 9 10; do
  if docker logs "$container" 2>&1 | grep -q '^signal-ready$'; then
    ready=1
    break
  fi
  sleep 0.2
done
if [ "$ready" -ne 1 ]; then
  echo "signal probe did not become ready" >&2
  exit 1
fi
docker stop --time 5 "$container" >/dev/null
exit_code="$(docker inspect "$container" --format '{{.State.ExitCode}}')"
container=""
docker rm "backend-signal-$$" >/dev/null
if [ "$exit_code" -ne 0 ]; then
  echo "SIGTERM probe exit=$exit_code (expected graceful 0)" >&2
  exit 1
fi

echo "✓ container runtime: non-root UID/GID, read-only root, writable tmpfs/uploads, graceful SIGTERM"
