FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app
ARG SK_RELEASE_REVISION=development
ARG SK_RELEASE_ID=development
LABEL org.opencontainers.image.revision=$SK_RELEASE_REVISION \
      org.scholarkernel.release=$SK_RELEASE_ID
ENV NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1
RUN apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update && \
    apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 install -y --no-install-recommends openssl ca-certificates && \
    rm -rf /var/lib/apt/lists/*

FROM base AS schema
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --ignore-scripts --no-audit --no-fund
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN node_modules/.bin/prisma generate

FROM schema AS builder
COPY next.config.ts postcss.config.mjs tsconfig.json ./
COPY src ./src
COPY public ./public
ARG NEXT_PUBLIC_BASE_PATH=""
ARG NEXT_PUBLIC_COLLAB_URL=""
ENV NEXT_PUBLIC_BASE_PATH=$NEXT_PUBLIC_BASE_PATH NEXT_PUBLIC_COLLAB_URL=$NEXT_PUBLIC_COLLAB_URL
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" \
    ENCRYPTION_SECRET="build-only-placeholder-not-used-at-runtime" npm run build

# Migration owner credentials only enter this one-shot container at runtime.
FROM schema AS migrator
COPY tsconfig.json ./
COPY src/lib/prisma.ts ./src/lib/
COPY src/lib/ops/vector.ts src/lib/ops/runtime-role.ts ./src/lib/ops/
COPY scripts/ops/vector-index.ts scripts/ops/recovery.ts scripts/ops/release-core.mjs ./scripts/ops/
USER node
CMD ["npm", "run", "db:migrate"]

FROM base AS production-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM production-deps AS worker
ENV NODE_ENV=production
COPY --from=schema /app/generated ./generated
COPY tsconfig.json ./
COPY src ./src
COPY scripts/cleanup-retention.ts scripts/rotate-keys.ts ./scripts/
COPY scripts/ops/worker-health.ts ./scripts/ops/
USER node
CMD ["node", "--import", "tsx", "src/worker/index.ts"]

FROM base AS runner
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_MANUAL_SIG_HANDLE=1
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
RUN mkdir -p logs .next/cache && chown node:node logs .next/cache
USER node
EXPOSE 3000
CMD ["node", "server.js"]
