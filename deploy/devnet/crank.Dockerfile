# The devnet demo's crank (D-058): the same crank as deploy/Dockerfile, with
# its fee payer given as RAMPHUB_CRANK_KEYPAIR (the key's JSON bytes).
FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392
ENV CI=1 COREPACK_HOME=/opt/corepack NODE_NO_WARNINGS=1
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/curve-math-ts/package.json packages/curve-math-ts/
COPY packages/sdk/package.json packages/sdk/
COPY apps/localnet/package.json apps/localnet/
COPY apps/crank/package.json apps/crank/
COPY apps/indexer/package.json apps/indexer/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --prod --filter @ramphub-perp/crank... && pnpm store prune
COPY packages/curve-math-ts/src packages/curve-math-ts/src
COPY packages/sdk/src packages/sdk/src
COPY apps/crank/src apps/crank/src
USER node
WORKDIR /app/apps/crank
CMD ["node", "--import", "tsx", "src/main.ts"]
