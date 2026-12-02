# The crank and the indexer, built from the repository root:
#
#   docker build -f deploy/Dockerfile --target crank -t ramphub-crank .
#   docker build -f deploy/Dockerfile --target indexer -t ramphub-indexer .
#
# No key is ever copied into an image: the crank's fee-payer keypair is
# mounted at run time (deploy/OPERATIONS.md). Both run as the unprivileged
# `node` user and log one JSON object per line to stdout.

# Node 22.23.3, the version the repository is tested with.
FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS workspace
ENV CI=1 COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app
# Manifests first, so dependencies are cached until the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/curve-math-ts/package.json packages/curve-math-ts/
COPY packages/sdk/package.json packages/sdk/
COPY apps/localnet/package.json apps/localnet/
COPY apps/crank/package.json apps/crank/
COPY apps/indexer/package.json apps/indexer/

FROM workspace AS crank
RUN pnpm install --frozen-lockfile --prod --filter @ramphub-perp/crank... && pnpm store prune
COPY packages/curve-math-ts/src packages/curve-math-ts/src
COPY packages/sdk/src packages/sdk/src
COPY apps/crank/src apps/crank/src
USER node
WORKDIR /app/apps/crank
ENTRYPOINT ["node", "--import", "tsx", "src/main.ts"]

FROM workspace AS indexer
RUN pnpm install --frozen-lockfile --prod --filter @ramphub-perp/indexer... && pnpm store prune
COPY packages/curve-math-ts/src packages/curve-math-ts/src
COPY packages/sdk/src packages/sdk/src
COPY apps/indexer/src apps/indexer/src
RUN mkdir -p /data && chown node:node /data
VOLUME /data
ENV RAMPHUB_INDEXER_DB=/data/indexer.sqlite \
    RAMPHUB_INDEXER_HOST=0.0.0.0 \
    RAMPHUB_INDEXER_PORT=8787 \
    NODE_NO_WARNINGS=1
EXPOSE 8787
USER node
WORKDIR /app/apps/indexer
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "--import", "tsx", "src/main.ts"]
