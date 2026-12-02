# Operations runbook

How to run and watch the off-chain parts of Ramphub Perp, and what to do
when something goes wrong. Deploying the program itself is
`scripts/deploy/deploy.sh` (DECISIONS.md D-039, BLOCKERS.md B-005).

## What runs where

| Part                   | Who runs it                  | If it stops                                                                                                      |
| ---------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Program `ramphub_perp` | Solana                       | —                                                                                                                |
| Floor and take-profit  | Phoenix (native conditional) | Never depends on us: it rests on Phoenix and fills without a crank                                               |
| Crank `ramphub-crank`  | Anyone; ideally several      | Leverage stops stepping until someone cranks. Floors still hold. Owners can always close                         |
| Indexer                | Us (optional)                | The web app reads the chain directly, more slowly (D-033). Nothing is lost on-chain                              |
| Web app                | Us                           | Users can't use the UI. Positions and floors are unaffected; the crank keeps working; `close_policy` is on-chain |

Nothing off-chain holds user funds or any permission over them. The crank's
key only pays network fees and receives tips.

## Images

```sh
docker build -f deploy/Dockerfile --target crank -t ramphub-crank .
docker build -f deploy/Dockerfile --target indexer -t ramphub-indexer .
```

Both run as the unprivileged `node` user on the pinned Node 22 image and log
one JSON object per line to stdout. `.dockerignore` lets only the manifests
and runtime sources into the build, so keys, `.env` files and builds can never
end up in an image. The compose file runs both:

```sh
RAMPHUB_RPC_URL=https://<rpc> \
RAMPHUB_CRANK_KEYPAIR_FILE=/secure/crank-keypair.json \
RAMPHUB_LOOKUP_TABLES=<lookupTable from config/mainnet.json> \
docker compose -f deploy/compose.yml up -d --build
```

Checked on 2026-10-06 against the local Phoenix exchange: both images build,
and the compose stack came up with the indexer healthy and the crank ticking
in dry run.

## The crank

- **Key:** a dedicated hot key with a small balance (for example 0.2 SOL). It
  pays transaction fees and collects tips; it has no power over policies.
  Mount it read-only; the container's `node` user (uid 1000) must be able to
  read it.
- **Start in dry run** (`RAMPHUB_DRY_RUN=1`): it simulates every rebalance
  and sends nothing. Switch to `0` once the logs look right.
- **Settings:** `RAMPHUB_LOOKUP_TABLES` is required on mainnet (transactions
  carry 30+ accounts). `RAMPHUB_PRIORITY_FEE` is in micro-lamports per compute
  unit; a rebalance uses about 170k to 230k units (D-035).
  `RAMPHUB_MIN_TIP` makes it skip resizes that pay less than the fee.
  `--help` lists the rest.
- **Run more than one,** with different RPC providers. The program allows one
  resize per policy per slot and rejects no-ops, so duplicate cranks waste
  only fees on failed simulations, never money.

## The indexer

- **RPC with full transaction history.** Steps are read from each policy's
  transaction history. An RPC that prunes history can't backfill: a fresh
  indexer on the local validator (which keeps only recent blocks) saw all 13
  policies but none of their older steps. Use a provider with archival
  `getSignaturesForAddress` and `getTransaction`.
- **Keep `/data` on a persistent volume.** The SQLite file is the indexer's
  memory; losing it means a full re-read.
- **Read-only.** `GET /health`, `/policies?owner=&status=`,
  `/policies/:address` and `/policies/:address/steps`. Bind it to localhost and
  publish it through a TLS proxy.

## The web app

It is a Next.js app: five static pages and one server-rendered route
(`/positions/[address]`), so it needs `next start` (Node 22) or a host that
runs Next.js. Nothing here publishes it.

1. Copy `apps/web/.env.example` to `apps/web/.env.production.local` (git-ignored)
   or set the same variables in the host's build settings. They're all
   public: Next.js inlines them into the browser bundle.
2. `pnpm install --frozen-lockfile && pnpm --filter @ramphub-perp/web build`,
   then `pnpm --filter @ramphub-perp/web start` behind TLS.
3. Check the headers: `curl -sI https://<host>/trade`. The
   `Content-Security-Policy` must list your RPC, your indexer and
   `perp-api.phoenix.trade` under `connect-src`, and nothing else. It is built
   from the same variables at build time, so changing an endpoint means
   rebuilding.

The headers (D-042) forbid framing, which protects a page that asks wallets
to sign from clickjacking. They also limit where the page may connect and
load code from, and send HSTS in production.

## Monitoring

Alert on these log events and checks:

| Signal                                                                  | Meaning                                                                                              | Action                                                                                                                        |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| crank `fatal`, or no `tick` for 1 minute                                | The crank stopped                                                                                    | Restart; check the RPC                                                                                                        |
| crank `tick_error`                                                      | A pass failed (usually the RPC)                                                                      | Repeated: switch RPC                                                                                                          |
| crank `failed`                                                          | A rebalance transaction failed; `logs` holds the program's reason                                    | One-off after a price jump is normal. Repeated for one policy: read the logs, check that policy                               |
| crank `low_balance`                                                     | The crank key is under 0.01 SOL                                                                      | Top it up                                                                                                                     |
| crank `skipped` with `stale` for every policy                           | Phoenix's mark is older than the config's limit: Phoenix oracle or market trouble                    | Nothing to do on our side; floors rest on Phoenix. Watch Phoenix's status                                                     |
| crank `flight_bypassed`                                                 | The Flight route failed and the order went straight to Phoenix (allowed for orders that reduce risk) | Check the Flight builder in the config and Flight's status; fees on those orders were not collected                           |
| crank `record_only` after a `failed` resize                             | Phoenix refused the resize; the peak and arming were saved without trading (D-048)                   | One-off is normal. Repeated for one policy: read the `failed` logs (margin, market mode, liquidity)                           |
| crank `skipped` with `tip 0 below minimum`                              | That policy's tip vault is empty, so third-party cranks won't serve it                               | The owner tops up tips (position page, "top up tips"); its floor holds regardless                                             |
| crank `tick` with `due` > 0 and `sent` = 0 for many passes              | Due policies are not being sent                                                                      | Check `failed` events and the key's balance                                                                                   |
| indexer `/health` failing, or `lastSyncAt` older than 1 minute          | The indexer is stuck                                                                                 | Restart; check the RPC; the web app falls back to the chain meanwhile                                                         |
| indexer `sync_policy_error`                                             | One policy's history could not be read                                                               | Usually a pruning RPC; see above                                                                                              |
| `scripts/phoenix-programs.mjs` exits 1 (daily `phoenix-watch` workflow) | Phoenix changed one of its programs on mainnet                                                       | Re-run `scripts/test-integration.sh` on the new binaries (delete `.phoenix-bpf/`); fix and upgrade before trusting it (D-054) |

## Incidents

**Phoenix outage or stale prices.** The program refuses to rebalance on a
stale mark, and Hawkeye refuses withdrawals on one, so closes wait too.
Floors and take-profits rest on Phoenix and execute when Phoenix does. When
prices return, cranks resume; a mark already past a stop is closed by the
next rebalance (D-028). Tell users plainly that funds are safe and waiting
on Phoenix.

**Delegated onboarding running out.** Only if the web app is built with
`NEXT_PUBLIC_ONBOARDING=delegated`. Each new trade then spends one use of the
onboarder's Phoenix permission, the account at seeds
`["permission", <Phoenix risk authority>, <onboarder PDA>]` under Phoenix's
program. Its `num_signer_actions_remaining` (Rise `PermissionAccount`) says
how many are left; anyone can spend them by opening trades (REVIEW.md L-8).
When it runs low, rebuild the app with `NEXT_PUBLIC_ONBOARDING=api` (the
default, D-037). Open trades are unaffected.

**A bug in the program.** Pause new policies: the multisig runs
`update-config` with `"newPoliciesPaused": true` in `config/mainnet.json`,
using `ramphub-admin update-config --config config/mainnet.json
--authority <vault>` and importing the printed transaction into Squads.
The pause blocks only new policies. Rebalances, edits, closes and tip
withdrawals keep working, so users can leave. Then fix, audit, and upgrade
through the multisig (below).

**Upgrading the program.** Build verifiably from a clean, pushed commit
(`solana-verify build --library-name ramphub_perp --base-image
solanafoundation/solana-verifiable-build:4.2.2`). Write a buffer with
`solana program write-buffer target/deploy/ramphub_perp.so`, then hand the
buffer to the vault with
`solana program set-buffer-authority <buffer> --new-buffer-authority <vault>`.
Propose the upgrade in Squads (Programs → upgrade) and let the time lock
run. After it lands, compare `solana-verify get-program-hash <program id>`
with the build's hash. SBPF v0 builds can't be deployed once SIMD-0500
activates on mainnet (D-039).

**Crank key leaked.** Its only power is spending its own SOL. Move what's
left, create a new key and restart with it.

**Indexer data lost.** Start it with an empty `/data` on an archival RPC; it
re-reads everything.
