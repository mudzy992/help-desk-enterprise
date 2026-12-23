import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { URL } from "node:url";
import { test } from "node:test";
import { validateContainerContract } from "./check-container-contract.mjs";

const image = "node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402";
const dockerfile = `
FROM ${image} AS production-deps
COPY package*.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts
FROM ${image} AS builder
RUN npm ci --include=dev
FROM builder AS migration
USER node
ENTRYPOINT ["node", "scripts/run-release-migrations.mjs"]
FROM builder AS operator-artifacts
RUN rm -f /usr/app/dist/src/cli/ensure-e2e-actors.* && test ! -e /usr/app/dist/src/cli/ensure-e2e-actors.js
FROM builder AS runtime-artifacts
RUN mkdir -p /tmp/runtime-cli && cp /usr/app/dist/src/cli/worker-health.js /tmp/runtime-cli/worker-health.js && rm -rf /usr/app/dist/src/cli && mkdir -p /usr/app/dist/src/cli && mv /tmp/runtime-cli/worker-health.js /usr/app/dist/src/cli/worker-health.js && rm -rf /tmp/runtime-cli && test -f /usr/app/dist/src/cli/worker-health.js && test "$(find /usr/app/dist/src/cli -type f | wc -l)" -eq 1 && test -f /usr/app/dist/src/seed-database.js
FROM ${image} AS runtime-base
WORKDIR /usr/app
COPY --chown=node:node --from=production-deps /usr/app/node_modules ./node_modules
COPY --chown=node:node --from=builder /usr/app/package*.json ./
RUN node -e 'const fs=require("node:fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));for(const name of Object.keys(p.scripts||{})){if(name.startsWith("cli:")||name==="authz:assignments:report"||name==="service-forms:patterns:audit")delete p.scripts[name]}'
RUN apk add --no-cache zlib=1.4-r0 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
RUN mkdir -p /usr/app/uploads && chown node:node /usr/app/uploads
COPY --chown=node:node --from=builder /usr/app/content ./content
ENV NODE_ENV=production
ENV UPLOAD_ROOT=/usr/app/uploads
STOPSIGNAL SIGTERM
USER node
FROM runtime-base AS operator
COPY --chown=node:node --from=operator-artifacts /usr/app/dist ./dist
ENTRYPOINT ["node"]
CMD ["--version"]
FROM runtime-base AS runtime
COPY --chown=node:node --from=runtime-artifacts /usr/app/dist ./dist
RUN test -f /usr/app/dist/src/cli/worker-health.js && test "$(find /usr/app/dist/src/cli -type f | wc -l)" -eq 1 && test -f /usr/app/dist/src/seed-database.js
CMD ["node", "dist/src/main.js"]
`;

const service = (name) => `  ${name}:
    build: ./backend
${name === "backend" ? `    environment:
      <<: [*app-environment]
      E2E_TARGET_DISPOSABLE: \${E2E_TARGET_DISPOSABLE:-false}
      E2E_TARGET_ID: \${E2E_TARGET_ID:-}
      E2E_TARGET_DATABASE_FINGERPRINT: \${E2E_TARGET_DATABASE_FINGERPRINT:-}
` : `    environment:
      <<: [*app-environment]
`}    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=64m,mode=1777
    volumes:
      - \${APP_FILES_ROOT:-/mnt/shared-app-files/service-desk}:/usr/app/uploads
`;
const operatorService = `  operator:
    profiles: ["ops"]
    build:
      context: ./backend
      target: operator
    restart: "no"
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=64m,mode=1777
    entrypoint: ["node"]
    volumes:
      - \${APP_FILES_ROOT:-/mnt/shared-app-files/service-desk}:/usr/app/uploads
    networks:
      - default
      - redis_net
      - db_net
`;
const compose = `x-app-environment: &app-environment
  GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW: \${GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW:-300}
services:
  storage-init:
    user: "0:0"
    command:
      - chown -R 1000:1000 /usr/app/uploads
    volumes:
      - \${APP_FILES_ROOT:-/mnt/shared-app-files/service-desk}:/usr/app/uploads
  frontend:
    image: frontend
  migrator:
    profiles: ["release"]
    build:
      target: migration
${service("backend")}${service("worker")}${operatorService}  clamav:
    image: clamav
`;

test("accepts digest-pinned runtime and separate one-shot operator image", () => {
  assert.deepEqual(validateContainerContract(dockerfile, compose), []);
});

test("requires the bounded anonymous-health rate budget in the shared app environment", () => {
  const withoutHealthBudget = compose.replace(
    '  GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW: ${GLOBAL_HTTP_HEALTH_RATE_LIMIT_REQUESTS_PER_WINDOW:-300}\n',
    '',
  );
  assert.ok(
    validateContainerContract(dockerfile, withoutHealthBudget).some((problem) =>
      problem.includes("bounded 300/minute anonymous-health ingress budget"),
    ),
  );
});

test("requires API and worker to inherit the shared app-environment anchor", () => {
  const withoutSharedEnvironment = compose.replaceAll(
    '      <<: [*app-environment]\n',
    '',
  );
  const problems = validateContainerContract(dockerfile, withoutSharedEnvironment);
  assert.ok(problems.includes("compose backend: must inherit the shared bounded app environment"));
  assert.ok(problems.includes("compose worker: must inherit the shared bounded app environment"));
});

test("rejects known vulnerable zlib version", () => {
  const vulnerable = dockerfile.replace("zlib=1.4-r0", "zlib=1.3.2-r1");
  assert.ok(
    validateContainerContract(vulnerable, compose).some((problem) =>
      problem.includes("sigurnosna zlib verzija nije zaključana"),
    ),
  );
});

test("rejects root runtime and missing backend hardening", () => {
  const problems = validateContainerContract(
    dockerfile.replace("USER node\nFROM runtime-base AS operator", "USER root\nFROM runtime-base AS operator").replace("STOPSIGNAL SIGTERM\n", ""),
    compose.replaceAll("    read_only: true\n", ""),
  );
  assert.ok(problems.includes("Dockerfile runtime: nedostaje `USER node`"));
  assert.ok(problems.includes("Dockerfile runtime: nedostaje `STOPSIGNAL SIGTERM`"));
  assert.ok(problems.includes("compose backend: nedostaje read_only"));
  assert.ok(problems.includes("compose worker: nedostaje read_only"));
});

test("production runtime uses only the filtered CLI tree and preserves bootstrap", () => {
  const unsafe = dockerfile.replace(
    "RUN mkdir -p /tmp/runtime-cli && cp /usr/app/dist/src/cli/worker-health.js /tmp/runtime-cli/worker-health.js && rm -rf /usr/app/dist/src/cli && mkdir -p /usr/app/dist/src/cli",
    "RUN mkdir -p /tmp/runtime-cli && cp /usr/app/dist/src/cli/worker-health.js /tmp/runtime-cli/worker-health.js && test -f /usr/app/dist/src/cli/worker-health.js",
  );
  const problems = validateContainerContract(unsafe, compose);
  assert.ok(problems.some((problem) => problem.includes("runtime artifacts")));
});

test("final images cannot inherit unfiltered operational CLI layers", () => {
  const runtimeLeak = dockerfile.replace(
    "COPY --chown=node:node --from=runtime-artifacts /usr/app/dist ./dist",
    "COPY --chown=node:node --from=builder /usr/app/dist ./dist",
  );
  assert.ok(validateContainerContract(runtimeLeak, compose).some((problem) =>
    problem.includes("final image must copy only the filtered runtime artifacts"),
  ));

  const baseLeak = dockerfile.replace(
    "COPY --chown=node:node --from=builder /usr/app/package*.json ./",
    "COPY --chown=node:node --from=builder /usr/app/dist ./dist\nCOPY --chown=node:node --from=builder /usr/app/package*.json ./",
  );
  assert.ok(validateContainerContract(baseLeak, compose).some((problem) =>
    problem.includes("unfiltered CLI dist must not enter a shared base layer"),
  ));

  const operatorLeak = dockerfile.replace(
    "COPY --chown=node:node --from=operator-artifacts /usr/app/dist ./dist",
    "COPY --chown=node:node --from=builder /usr/app/dist ./dist",
  );
  assert.ok(validateContainerContract(operatorLeak, compose).some((problem) =>
    problem.includes("prefiltered artifacts"),
  ));
});

test("builder USER cannot satisfy the runtime USER contract", () => {
  const unsafe = dockerfile.replace("USER node\nFROM runtime-base AS operator", "USER root\nFROM runtime-base AS operator");
  assert.ok(validateContainerContract(unsafe, compose).some((problem) => problem.includes("USER node")));
});

test("rejects mutable base, install fallback and builder dependencies in runtime", () => {
  const unsafe = dockerfile
    .replace(image, "node:22-alpine")
    .replace("RUN npm ci --include=dev", "RUN npm ci --include=dev || npm install")
    .replace("zlib=1.4-r0", "zlib")
    .replace("--from=production-deps /usr/app/node_modules", "--from=builder /usr/app/node_modules");
  const problems = validateContainerContract(unsafe, compose);
  assert.ok(problems.some((problem) => problem.includes("digest-pinned")));
  assert.ok(problems.some((problem) => problem.includes("fallback")));
  assert.ok(problems.some((problem) => problem.includes("zlib")));
  assert.ok(problems.some((problem) => problem.includes("builder node_modules")));
});

test("operator profile is isolated, non-root and filters E2E actor provisioning before COPY", () => {
  const unsafe = dockerfile.replace(
    "RUN rm -f /usr/app/dist/src/cli/ensure-e2e-actors.* && test ! -e /usr/app/dist/src/cli/ensure-e2e-actors.js",
    "RUN true",
  );
  const composeWithoutProfile = compose.replace('    profiles: ["ops"]\n', "");
  const problems = validateContainerContract(unsafe, composeWithoutProfile);
  assert.ok(problems.some((problem) => problem.includes("E2E actor provisioning must be removed")));
  assert.ok(problems.some((problem) => problem.includes("ops-only profile")));
});

test("runtime package probe survives the container shell and preserves only bootstrap scripts", () => {
  const runtimeScript = readFileSync(new URL("./test-container-runtime.sh", import.meta.url), "utf8");
  const oneLiner = /node -e "([^"\n]+)"/u.exec(runtimeScript)?.[1];
  assert.ok(oneLiner, "runtime probe must contain its inline Node assertion");
  assert.ok(!oneLiner.includes("'"), "single quotes would terminate the outer `sh -c` script");
  assert.ok(!oneLiner.includes('"'), "unescaped double quotes would terminate the inline Node argument");

  const root = mkdtempSync(path.join(os.tmpdir(), "container-runtime-package-"));
  try {
    const packagePath = path.join(root, "package.json");
    const runProbe = (scripts) => {
      writeFileSync(packagePath, JSON.stringify({ scripts }), "utf8");
      return spawnSync("sh", ["-eu", "-c", `node -e "${oneLiner}"`], {
        cwd: root,
        encoding: "utf8",
      });
    };
    const safe = runProbe({ "db:seed": "node seed.js", "db:init": "node init.js" });
    assert.equal(safe.status, 0, safe.stderr);

    const leaked = runProbe({ "db:seed": "node seed.js", "db:init": "node init.js", "cli:unsafe": "node unsafe.js" });
    assert.equal(leaked.status, 1, leaked.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
