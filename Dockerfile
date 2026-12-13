FROM node:22-bookworm-slim AS builder
WORKDIR /app
ARG DEBIAN_MIRROR="http://deb.debian.org"
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources
RUN apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update && apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
ARG NPM_REGISTRY="https://registry.npmjs.org"
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --registry=$NPM_REGISTRY
COPY . .
ARG NEXT_PUBLIC_BASE_PATH=""
ARG NEXT_PUBLIC_COLLAB_URL=""
ENV NEXT_PUBLIC_BASE_PATH=$NEXT_PUBLIC_BASE_PATH NEXT_PUBLIC_COLLAB_URL=$NEXT_PUBLIC_COLLAB_URL
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" \
    ENCRYPTION_SECRET="build-only-placeholder-not-used-at-runtime" npm run build

FROM builder AS migrator
USER node
CMD ["npm", "run", "db:migrate"]

FROM builder AS worker
ENV NODE_ENV=production
USER node
CMD ["./node_modules/.bin/tsx", "src/worker/index.ts"]

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_MANUAL_SIG_HANDLE=1
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
RUN mkdir -p logs && chown node:node logs
USER node
EXPOSE 3000
CMD ["node", "server.js"]
