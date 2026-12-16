# The digest is intentionally shared by every stage: a tag update cannot silently
# change either the compiler or runtime base. Renovation requires a reviewed diff.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS production-deps

WORKDIR /usr/app
COPY package*.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && npm cache clean --force

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS builder

WORKDIR /usr/app
COPY package*.json ./
COPY prisma ./prisma/
# Build tools are devDependencies. `npm ci` is strict: lock drift or an install
# failure stops the image build; there is deliberately no `npm install` fallback.
RUN npm ci --include=dev
COPY . .

ENV DATABASE_URL="postgresql://user:pass@host:5432/db"
# W2.20 (`BA-authentication-07`): generate through the offline wrapper. Prisma's CLI
# would otherwise fetch `schema-engine` from binaries.prisma.sh even though `generate`
# only needs the WASM engine bundled in the npm package — a network dependency inside
# the image build. The wrapper fails loudly if anything ever needs the real binary.
RUN node scripts/prisma-offline.mjs generate
RUN npm run build
RUN test -f dist/src/main.js && test -f dist/src/worker.js

# Release-only image: owns Prisma CLI and migrations; API/worker runtime does not.
FROM builder AS migration
USER node
ENTRYPOINT ["node", "scripts/run-release-migrations.mjs"]

# Materialize filtered artifacts in intermediate build stages before anything
# reaches either final image. Removing files after COPY would leave their bytes
# recoverable from an earlier image layer.
FROM builder AS operator-artifacts
RUN rm -f /usr/app/dist/src/cli/ensure-e2e-actors.* \
    && test ! -e /usr/app/dist/src/cli/ensure-e2e-actors.js

FROM builder AS runtime-artifacts
RUN mkdir -p /tmp/runtime-cli \
    && cp /usr/app/dist/src/cli/worker-health.js /tmp/runtime-cli/worker-health.js \
    && rm -rf /usr/app/dist/src/cli \
    && mkdir -p /usr/app/dist/src/cli \
    && mv /tmp/runtime-cli/worker-health.js /usr/app/dist/src/cli/worker-health.js \
    && rm -rf /tmp/runtime-cli \
    && test -f /usr/app/dist/src/cli/worker-health.js \
    && test "$(find /usr/app/dist/src/cli -type f | wc -l)" -eq 1 \
    && test -f /usr/app/dist/src/seed-database.js

# Common production-dependency base for the two deliberately separate artifacts:
#   * runtime: API/worker executable + worker-health + separately classified seed
#   * operator: one-shot, non-root maintenance runner (no npm/dev toolchain)
# It intentionally contains no compiled CLI files; each final target copies a
# separately filtered `dist` tree from its dedicated intermediate stage.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime-base

WORKDIR /usr/app
COPY --chown=node:node --from=production-deps /usr/app/node_modules ./node_modules
COPY --chown=node:node --from=builder /usr/app/package*.json ./
# The npm CLI is removed below; remove every operational CLI package alias as well.
# Operator commands are invoked directly with `node dist/src/cli/<name>.js`.
RUN node -e 'const fs=require("node:fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));for(const name of Object.keys(p.scripts||{})){if(name.startsWith("cli:")||name==="authz:assignments:report"||name==="service-forms:patterns:audit")delete p.scripts[name]}fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")' \
    && node -e 'const s=JSON.parse(require("node:fs").readFileSync("package.json","utf8")).scripts||{};if(Object.keys(s).some(n=>n.startsWith("cli:")||n==="authz:assignments:report"||n==="service-forms:patterns:audit"))process.exit(1)'
# Generisano ogledalo dokumentacije za /docs rute.
COPY --chown=node:node --from=builder /usr/app/content ./content
# libssl3/libcrypto3 are raised to the patched Alpine build because the pinned
# base still ships 3.5.9-r0 (CVE-2026-95691/95692/107496/88823). The lower bound
# keeps the build working when Alpine publishes a newer patch.
# busybox (and its ssl_client/binsh subpackages) are raised the same way: the
# pinned base ships 1.37.0-r31, which the image scan reports as CVE-2026-140044.
RUN apk add --no-cache zlib=1.4-r0 'libssl3>=3.5.9-r1' 'libcrypto3>=3.5.9-r1' \
    'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' && \
    rm -rf /usr/local/lib/node_modules/npm \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack && \
    mkdir -p /usr/app/uploads && chown node:node /usr/app/uploads

ENV NODE_ENV=production
ENV PORT=10001
ENV UPLOAD_ROOT=/usr/app/uploads

EXPOSE 10001
STOPSIGNAL SIGTERM
USER node

# Explicit opt-in maintenance artifact; the runner-only actor executable is
# already removed from operator-artifacts before its tree is copied here.
FROM runtime-base AS operator
COPY --chown=node:node --from=operator-artifacts /usr/app/dist ./dist
ENTRYPOINT ["node"]
CMD ["--version"]

# Default API/worker runtime has no operational CLI bytes in its image layers.
# The separately classified db:seed/db:init bootstrap remains available.
FROM runtime-base AS runtime
COPY --chown=node:node --from=runtime-artifacts /usr/app/dist ./dist
RUN test -f /usr/app/dist/src/cli/worker-health.js \
    && test "$(find /usr/app/dist/src/cli -type f | wc -l)" -eq 1 \
    && test -f /usr/app/dist/src/seed-database.js

CMD ["node", "dist/src/main.js"]
