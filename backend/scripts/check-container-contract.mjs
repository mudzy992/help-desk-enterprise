#!/usr/bin/env node
/* global console */
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export function validateContainerContract(dockerfile, compose) {
  const problems = [];
  const stages = [...dockerfile.matchAll(/^FROM\s+([^\s]+)(?:\s+AS\s+([^\s]+))?\s*$/gimu)];
  const digestPattern = /^node:22-alpine@sha256:[a-f0-9]{64}$/u;
  const namedStages = new Set();
  let invalidBase = false;
  for (const stage of stages) {
    const base = stage[1];
    if (!digestPattern.test(base) && !namedStages.has(base.toLowerCase())) invalidBase = true;
    if (stage[2] !== undefined) namedStages.add(stage[2].toLowerCase());
  }
  if (stages.length < 6 || invalidBase) {
    problems.push("Dockerfile supply chain: external bases must be digest-pinned and internal stages may only inherit a declared stage");
  }
  const stageText = (name) => {
    const match = stages.find((stage) => stage[2]?.toLowerCase() === name);
    if (match === undefined) return "";
    const next = stages.find((stage) => stage.index > match.index);
    return dockerfile.slice(match.index, next?.index);
  };
  const operatorArtifacts = stageText("operator-artifacts");
  const runtimeArtifacts = stageText("runtime-artifacts");
  const runtimeBase = stageText("runtime-base");
  const operatorStage = stageText("operator");
  const finalStage = stageText("runtime");
  const runtimeContract = `${runtimeBase}\n${finalStage}`;
  const requireFinal = (pattern, message) => {
    if (!pattern.test(runtimeContract)) problems.push(`Dockerfile runtime: ${message}`);
  };
  if (stages.at(-1)?.[2]?.toLowerCase() !== "runtime") {
    problems.push("Dockerfile runtime: the default build target must remain the production runtime stage");
  }
  if (!/^FROM runtime-base AS runtime$/mu.test(finalStage)) {
    problems.push("Dockerfile runtime: production runtime must inherit the pruned production-dependency base");
  }
  if (!/^COPY --chown=node:node --from=runtime-artifacts \/usr\/app\/dist \.\/dist$/mu.test(finalStage)) {
    problems.push("Dockerfile runtime: final image must copy only the filtered runtime artifacts");
  }
  if (/COPY[^\n]*--from=builder[^\n]*\/usr\/app\/dist/u.test(runtimeBase)) {
    problems.push("Dockerfile runtime-base: unfiltered CLI dist must not enter a shared base layer");
  }
  if (
    !/^FROM builder AS operator-artifacts$/mu.test(operatorArtifacts) ||
    !/rm -f \/usr\/app\/dist\/src\/cli\/ensure-e2e-actors\.\*/u.test(operatorArtifacts) ||
    !/test ! -e \/usr\/app\/dist\/src\/cli\/ensure-e2e-actors\.js/u.test(operatorArtifacts)
  ) {
    problems.push("Dockerfile operator artifacts: E2E actor provisioning must be removed before any final image layer");
  }
  if (
    !/^FROM builder AS runtime-artifacts$/mu.test(runtimeArtifacts) ||
    !/cp \/usr\/app\/dist\/src\/cli\/worker-health\.js \/tmp\/runtime-cli\/worker-health\.js/u.test(runtimeArtifacts) ||
    !/rm -rf \/usr\/app\/dist\/src\/cli/u.test(runtimeArtifacts) ||
    !/mv \/tmp\/runtime-cli\/worker-health\.js \/usr\/app\/dist\/src\/cli\/worker-health\.js/u.test(runtimeArtifacts) ||
    !/test -f \/usr\/app\/dist\/src\/seed-database\.js/u.test(runtimeArtifacts)
  ) {
    problems.push("Dockerfile runtime artifacts: only worker-health and the separately classified seed may be copied into runtime");
  }
  if (
    !/^FROM runtime-base AS operator$/mu.test(operatorStage) ||
    !/^COPY --chown=node:node --from=operator-artifacts \/usr\/app\/dist \.\/dist$/mu.test(operatorStage) ||
    !/^ENTRYPOINT \["node"\]$/mu.test(operatorStage) ||
    !/^CMD \["--version"\]$/mu.test(operatorStage)
  ) {
    problems.push("Dockerfile operator: the separate one-shot target must copy prefiltered artifacts from the non-root production base");
  }
  if (!/^FROM builder AS migration$[\s\S]*?^USER node$[\s\S]*?run-release-migrations\.mjs/mu.test(dockerfile)) {
    problems.push("Dockerfile migration: nedostaje release-only non-root migrator stage");
  }
  if (/npm\s+ci[^\n]*(?:\|\||;)\s*npm\s+install/u.test(dockerfile)) {
    problems.push("Dockerfile supply chain: npm ci ne smije imati npm install fallback");
  }
  if (!/^FROM\s+[^\s]+\s+AS\s+production-deps\s*$[\s\S]*?RUN npm ci --omit=dev --omit=optional --ignore-scripts/mu.test(dockerfile)) {
    problems.push("Dockerfile supply chain: nedostaje strict production-only dependency stage");
  }
  requireFinal(/^USER\s+node\s*$/mu, "nedostaje `USER node`");
  requireFinal(/^STOPSIGNAL\s+SIGTERM\s*$/mu, "nedostaje `STOPSIGNAL SIGTERM`");
  requireFinal(/mkdir -p \/usr\/app\/uploads && chown node:node \/usr\/app\/uploads/u, "uploads ownership nije pripremljen");
  requireFinal(/apk add --no-cache zlib=1\.4-r0/u, "sigurnosna zlib verzija nije zaključana");
  requireFinal(/rm -rf \/usr\/local\/lib\/node_modules\/npm[\s\\]*[\s\S]*\/usr\/local\/bin\/npm[\s\S]*\/usr\/local\/bin\/npx/u, "npm/npx toolchain nije uklonjen iz runtimea");
  requireFinal(/COPY --chown=node:node --from=builder/u, "builder artefakti nisu kopirani kao node owner");
  requireFinal(/COPY --chown=node:node --from=production-deps \/usr\/app\/node_modules \.\/node_modules/u, "runtime ne koristi production-only dependencies");
  requireFinal(/^COPY --chown=node:node --from=runtime-artifacts \/usr\/app\/dist \.\/dist$/mu, "final runtime must copy the filtered artifact tree");
  requireFinal(/test -f \/usr\/app\/dist\/src\/cli\/worker-health\.js/u, "worker health probe is missing from runtime");
  requireFinal(/test "\$\(find \/usr\/app\/dist\/src\/cli -type f \| wc -l\)" -eq 1/u, "runtime CLI directory must contain only worker-health");
  requireFinal(/test -f \/usr\/app\/dist\/src\/seed-database\.js/u, "separate bootstrap seed is missing from runtime");
  requireFinal(/^RUN node -e '.*name\.startsWith\("cli:"\).*delete p\.scripts\[name\]/mu, "runtime package must remove operational CLI script aliases while retaining bootstrap scripts");
  if (/--from=builder \/usr\/app\/node_modules/u.test(runtimeContract)) {
    problems.push("Dockerfile runtime: builder node_modules ne smije u runtime");
  }
  requireFinal(/ENV UPLOAD_ROOT=\/usr\/app\/uploads/u, "UPLOAD_ROOT nije apsolutni persistent path");

  const migratorStart = compose.indexOf("  migrator:");
  const backendStart = compose.indexOf("  backend:");
  if (migratorStart < 0 || !/target: migration/u.test(compose.slice(migratorStart, backendStart))) {
    problems.push("compose: nedostaje release-profile migration target");
  }
  const workerStart = compose.indexOf("  worker:");
  const backendBlock = compose.slice(backendStart, workerStart);
  const appEnvironmentStart = compose.indexOf("x-app-environment: &app-environment");
  const servicesStart = compose.indexOf("services:", appEnvironmentStart);
  const appEnvironmentBlock = appEnvironmentStart < 0 || servicesStart < 0
    ? ""
    : compose.slice(appEnvironmentStart, servicesStart);
  if (!appEnvironmentBlock.includes(
    '  GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW: ${GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW:-300}',
  )) {
    problems.push("compose app environment: missing the bounded 300/minute anonymous-health ingress budget");
  }
  for (const service of ["backend", "worker"]) {
    const serviceStart = compose.indexOf(`  ${service}:`);
    const laterService = compose.slice(serviceStart + 2).search(/^ {2}[a-z][a-z0-9-]*:/mu);
    const serviceBlock = serviceStart < 0
      ? ""
      : compose.slice(serviceStart, laterService < 0 ? undefined : serviceStart + 2 + laterService);
    if (!/^ {4}environment:$/mu.test(serviceBlock) || !serviceBlock.includes("*app-environment")) {
      problems.push(`compose ${service}: must inherit the shared bounded app environment`);
    }
  }
  if (/^ {4}command:.*prisma migrate deploy/mu.test(backendBlock)) {
    problems.push("compose backend: runtime replika ne smije pokretati migracije");
  }
  for (const declaration of [
    '      E2E_TARGET_DISPOSABLE: ${E2E_TARGET_DISPOSABLE:-false}',
    '      E2E_TARGET_ID: ${E2E_TARGET_ID:-}',
    '      E2E_TARGET_DATABASE_FINGERPRINT: ${E2E_TARGET_DATABASE_FINGERPRINT:-}',
  ]) {
    if (!backendBlock.includes(declaration)) {
      const label = declaration.trim().split(':')[0];
      problems.push(`compose backend: missing disposable E2E attestation environment ${label}`);
    }
  }
  const storageStart = compose.indexOf("  storage-init:");
  const frontendStart = compose.indexOf("  frontend:");
  const storageBlock = storageStart < 0 ? "" : compose.slice(storageStart, frontendStart);
  if (
    !/^ {4}user: "0:0"$/mu.test(storageBlock) ||
    !/chown -R 1000:1000 \/usr\/app\/uploads/u.test(storageBlock) ||
    !/\$\{APP_FILES_ROOT:-\/mnt\/shared-app-files\/service-desk\}:\/usr\/app\/uploads/u.test(storageBlock)
  ) {
    problems.push("compose: nedostaje storage-init ownership granica za centralni app-files direktorij");
  }

  for (const service of ["backend", "worker"]) {
    const start = compose.indexOf(`  ${service}:`);
    if (start < 0) {
      problems.push(`compose: nedostaje ${service} servis`);
      continue;
    }
    const next = compose.slice(start + 2).search(/^ {2}[a-z][a-z0-9-]*:/mu);
    const block = compose.slice(start, next < 0 ? undefined : start + 2 + next);
    const checks = [
      [/^ {4}read_only: true$/mu, "read_only"],
      [/^ {4}cap_drop:\n {6}- ALL$/mu, "cap_drop ALL"],
      [/^ {4}security_opt:\n {6}- no-new-privileges:true$/mu, "no-new-privileges"],
      [/^ {4}tmpfs:\n {6}- \/tmp:rw,noexec,nosuid,size=64m,mode=1777$/mu, "bounded /tmp tmpfs"],
      [
        /^ {4}volumes:\n {6}- \$\{APP_FILES_ROOT:-\/mnt\/shared-app-files\/service-desk\}:\/usr\/app\/uploads$/mu,
        "central persistent app-files bind mount",
      ],
    ];
    for (const [pattern, label] of checks) if (!pattern.test(block)) problems.push(`compose ${service}: nedostaje ${label}`);
  }
  const operatorStart = compose.indexOf("  operator:");
  if (operatorStart < 0) {
    problems.push("compose: nedostaje eksplicitni ops-profile operator servis");
  } else {
    const next = compose.slice(operatorStart + 2).search(/^ {2}[a-z][a-z0-9-]*:/mu);
    const operatorBlock = compose.slice(operatorStart, next < 0 ? undefined : operatorStart + 2 + next);
    const checks = [
      [/^ {4}profiles: \["ops"\]$/mu, "ops-only profile"],
      [/^ {4}build:\n {6}context: \.\/backend\n {6}target: operator$/mu, "operator image target"],
      [/^ {4}entrypoint: \["node"\]$/mu, "direct node entrypoint"],
      [/^ {4}restart: "no"$/mu, "one-shot restart policy"],
      [/^ {4}read_only: true$/mu, "read_only"],
      [/^ {4}cap_drop:\n {6}- ALL$/mu, "cap_drop ALL"],
      [/^ {4}security_opt:\n {6}- no-new-privileges:true$/mu, "no-new-privileges"],
      [/^ {4}tmpfs:\n {6}- \/tmp:rw,noexec,nosuid,size=64m,mode=1777$/mu, "bounded /tmp tmpfs"],
      [/^ {4}networks:\n {6}- default\n {6}- redis_net\n {6}- db_net$/mu, "database/redis/clamav networks"],
      [/\$\{APP_FILES_ROOT:-\/mnt\/shared-app-files\/service-desk\}:\/usr\/app\/uploads/u, "persistent privacy-ledger/uploads mount"],
    ];
    for (const [pattern, label] of checks) if (!pattern.test(operatorBlock)) problems.push(`compose operator: nedostaje ${label}`);
  }
  return problems;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const [dockerfile, compose] = await Promise.all([
    readFile(path.join(root, "backend/Dockerfile"), "utf8"),
    readFile(path.join(root, "docker-compose.yml"), "utf8"),
  ]);
  const problems = validateContainerContract(dockerfile, compose);
  if (problems.length > 0) {
    console.error("Backend container contract: PROBLEM");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log("✓ backend container contract: non-root, SIGTERM, read-only, dropped caps, bounded tmpfs, persistent uploads");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Backend container contract: PROBLEM — ${error.message}`);
    process.exit(1);
  });
}
