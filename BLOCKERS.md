# Blockers

Items only the project owner can provide. Each entry lists exactly what is needed
and the command to run once it is supplied. Resolving any of these is a
configuration change; no new code should be required.

## B-001 Phoenix protocol programs for the local test harness (network)

**Status:** open

**What is blocked:** integration tests against the real Phoenix programs
(`phoenix-rise-litesvm-test` with `PHOENIX_MAINNET_BPF_PROGRAMS=1`). The harness
downloads the deployed Phoenix Eternal, Ember, Hawkeye, Flight and Flicker
program binaries from a Solana mainnet RPC. The cloud environment used for
development denies every Solana RPC host (`api.mainnet-beta.solana.com`,
`api.devnet.solana.com` and all public alternatives returned a policy denial).

**Needed (either one):**

1. Allow `api.mainnet-beta.solana.com` (or another mainnet RPC host) in the
   environment's network settings, or run the tests on a machine with normal
   internet access.
2. Or point the harness at an RPC you control:
   `export PHOENIX_MAINNET_RPC_URL=https://<your-rpc-host>/<key>`

**Command once supplied:**

```sh
scripts/test-integration.sh          # fetches + caches the BPFs, runs all program integration tests
```

The fetched binaries are cached under `.phoenix-bpf/` (git-ignored) for 24 hours.

## B-002 Phoenix public market data API (network)

**Status:** open (does not block the build)

`perp-api.phoenix.trade` is also denied in the development environment. The
frontend uses it for markets, prices, depth and candles, and falls back to
bundled sample data when it is unreachable, so every screen and test still
works offline. No action is needed unless you want live data during local
development from this environment.

## B-003 Phoenix onboarding of program-owned (PDA) traders on mainnet

**Status:** open (does not block local development)

Each Ramphub Perp policy trades through a Phoenix trader whose authority is a
program PDA. New Phoenix traders start without trading capabilities, so mainnet
needs one of the onboarding paths in `DECISIONS.md` D-007.

**Request to send to Ellipsis Labs (copy as is):**

> Ramphub Perp is an on-chain program that opens Phoenix perps positions from
> program-owned trader accounts: each user position has its own trader
> authority, a PDA of our program, with an isolated subaccount. We would like to
> onboard those PDA authorities atomically from our program. Could you please:
>
> 1. Register Ramphub Perp as a Flight builder (builder authority: the key we
>    send you separately) and confirm that `set_onboarder_signer` may point at a
>    PDA of our program (`[b"onboarder"]` of our program id), so that our program
>    can co-sign Flight `onboard_trader` through `invoke_signed` when a user
>    opens a position. Our program needs these capabilities on the onboarded
>    traders: PlaceLimitOrder, PlaceMarketOrder, RiskReducingTrade,
>    RiskIncreasingTrade, DepositCollateral, WithdrawCollateral, plus the
>    ability to register an isolated subaccount (`RegisterTrader` with
>    `subaccount_index = 1`) and sync it with `SyncParentToChild`, and to place
>    and cancel position conditional orders.
> 2. Or, if you prefer, grant trader-onboarding permission to that PDA through a
>    Phoenix permission account (`["permission", risk_authority, our_pda]`) so we
>    can call `OnboardTraderDelegated` as in your `trader-onboarder` example.
> 3. Confirm that Phoenix accepts CPI calls whose trader authority is a PDA
>    signer (no on-curve or top-level-signer requirement) for deposits,
>    withdrawals, market orders, isolated subaccounts and conditional orders.

**What to do once granted:** put the builder authority and builder trader
account in `config/mainnet.json` and run
`scripts/admin/configure-flight.sh mainnet` (sets the onboarder signer and the
program's fee configuration). No program changes are needed.

## B-004 Pushing milestone tags

**Status:** open (does not block development)

The development environment's git proxy accepts pushes to the working branch
but rejects tag pushes (HTTP 403). Milestone tags are created locally and
listed with their commits in `scripts/milestone-tags.tsv`.

**Command to run from your machine:**

```sh
git fetch origin && git checkout main && scripts/push-milestone-tags.sh
```

## B-005 Program deploy keypair

**Status:** open (only needed to deploy)

The program id `i7AHKM62Pzuxq1sAPQ3dDFVcG441BWxSXoejJcHWPpc` comes from a
keypair generated in the development container (git-ignored, not
recoverable). Generate your own before deploying and point the code at it:

```sh
solana-keygen new -o keys/ramphub_perp-keypair.json
scripts/set-program-id.sh keys/ramphub_perp-keypair.json
```
