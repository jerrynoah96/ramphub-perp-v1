# The devnet demo's control API and price feed (D-058, deploy/devnet/README.md).
# Railway builds one Dockerfile per service (it cannot pick a stage), so each
# service of the demo has its own. The operator key arrives at run time as
# RAMPHUB_OPERATOR_KEY; config/devnet-demo.json holds addresses only.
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
# tsx is a development dependency of the localnet tool, so no --prod here.
RUN pnpm install --frozen-lockfile --filter @ramphub-perp/localnet... && pnpm store prune
COPY packages/curve-math-ts/src packages/curve-math-ts/src
COPY packages/sdk/src packages/sdk/src
COPY apps/localnet/src apps/localnet/src
COPY config/devnet-demo.json config/devnet-demo.json
USER node
WORKDIR /app/apps/localnet
CMD ["node", "--import", "tsx", "src/cli.ts", "serve", "--deployment", "/app/config/devnet-demo.json", "--host", "0.0.0.0", "--public"]
