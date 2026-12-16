#!/bin/sh
set -eu

image="${1:-help-desk-backend:operator}"
metadata="$(docker image inspect "$image" --format '{{.Config.User}}|{{.Config.StopSignal}}')"
if [ "$metadata" != "node|SIGTERM" ]; then
  echo "unexpected operator image metadata: $metadata (expected node|SIGTERM)" >&2
  exit 1
fi

docker run --rm \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m,mode=1777 \
  "$image" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const root = "/usr/app/dist/src/cli";
    const expected = [
      "apply-settings", "assets-directory-sync", "assets-import", "assets-seed-demo",
      "change-log-integrity", "change-log-retention", "classify-service-form-patterns",
      "config-package", "config-version-snapshots", "install-rerun", "privacy-replay",
      "rekey-asset-licenses", "report-role-assignment-anomalies", "reset-mfa",
      "seed-default-role-permissions", "secrets", "settings-secret-inventory", "worker-health",
    ];
    if (process.getuid?.() === 0 || process.getgid?.() === 0) throw new Error("operator image is root");
    for (const name of expected) {
      if (!fs.existsSync(path.join(root, `${name}.js`))) throw new Error(`operator CLI missing: ${name}`);
    }
    if (fs.existsSync(path.join(root, "ensure-e2e-actors.js"))) throw new Error("E2E actor command must stay runner-only");
    if (fs.readdirSync(root).filter((name) => name.endsWith(".js")).length !== expected.length) {
      throw new Error("operator image has an unclassified CLI entrypoint");
    }
    if (fs.existsSync("/usr/local/bin/npm") || fs.existsSync("/usr/local/bin/npx") || fs.existsSync("/usr/local/lib/node_modules/npm")) {
      throw new Error("operator image includes npm tooling");
    }
    if (!fs.existsSync("/usr/app/dist/src/seed-database.js")) throw new Error("bootstrap seed artifact missing");
    const scripts = JSON.parse(fs.readFileSync("/usr/app/package.json", "utf8")).scripts || {};
    if (Object.keys(scripts).some((name) => name.startsWith("cli:") || name === "authz:assignments:report" || name === "service-forms:patterns:audit")) {
      throw new Error("operator package exposes a runnable CLI alias");
    }
    console.log("operator image: 17 reviewed maintenance CLIs + worker-health; no E2E actor CLI, npm, or aliases");
  '
