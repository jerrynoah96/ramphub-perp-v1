# The devnet demo's web app (D-058). Its settings are public (NEXT_PUBLIC_*)
# and baked in at build time from the service's variables.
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
ARG NEXT_PUBLIC_CLUSTER
ARG NEXT_PUBLIC_RPC_URL
ARG NEXT_PUBLIC_INDEXER_URL
ARG NEXT_PUBLIC_LOCALNET_CONTROL_URL
ARG NEXT_PUBLIC_PROGRAM_ID
ARG NEXT_PUBLIC_PRIVY_APP_ID
ARG NEXT_PUBLIC_AURORA_APP_KEY
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --frozen-lockfile --filter @ramphub-perp/web...
COPY tsconfig.base.json ./
COPY packages/curve-math-ts/src packages/curve-math-ts/src
COPY packages/sdk/src packages/sdk/src
COPY apps/web/next.config.ts apps/web/postcss.config.mjs apps/web/tsconfig.json apps/web/
COPY apps/web/app apps/web/app
COPY apps/web/components apps/web/components
COPY apps/web/lib apps/web/lib
COPY apps/web/public apps/web/public
WORKDIR /app/apps/web
RUN pnpm exec next build && chown -R node:node .next
USER node
ENV NODE_ENV=production
CMD ["sh", "-c", "exec pnpm exec next start --hostname 0.0.0.0 --port ${PORT:-3000}"]
