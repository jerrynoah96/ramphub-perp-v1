# Blockers

Items only the project owner can provide. Each entry lists exactly what is needed
and the command to run once it is supplied. Resolving any of these is a
configuration change; no new code should be required.

## B-001 Phoenix protocol programs for the local test harness (network)

**Status:** resolved on the owner's machine (2026-10-02); still blocked in the
cloud development container

The harness (`phoenix-rise-litesvm-test` with
`PHOENIX_MAINNET_BPF_PROGRAMS=1`) dumps the deployed Phoenix Eternal, Ember,
Hawkeye, Flight and Flicker binaries from a Solana mainnet RPC. The cloud
container denies every Solana RPC host; a machine with normal internet access
fetches them (read-only, nothing is sent) and caches them under
`.phoenix-bpf/` (git-ignored) for 24 hours.

**Command:**

```sh
scripts/install-solana.sh            # once: pinned Agave 4.2.2 in .tools/
scripts/test-integration.sh          # probes, integration and Flight suites
```

To use your own RPC: `export PHOENIX_MAINNET_RPC_URL=https://<your-rpc-host>/<key>`.

## B-002 Phoenix public market data API (network)

**Status:** resolved on the owner's machine; blocked only in the cloud
container (does not block the build)

`perp-api.phoenix.trade` is reachable from a normal network. The frontend uses
it for markets, prices, depth and candles and falls back to bundled sample
data when it is unreachable, so every screen and test still works offline.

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

**Status:** resolved (2026-10-02): the tags were pushed from the owner's
machine. `scripts/push-milestone-tags.sh` remains for workspaces whose git
proxy refuses tag pushes.

## B-005 Program deploy keypair

**Status:** open (only needed to deploy)

The program id `i7AHKM62Pzuxq1sAPQ3dDFVcG441BWxSXoejJcHWPpc` comes from a
keypair generated in the development container (git-ignored, not
recoverable). Generate your own before deploying and point the code at it:

```sh
solana-keygen new -o keys/ramphub_perp-keypair.json
scripts/set-program-id.sh keys/ramphub_perp-keypair.json
```

## B-006 TradingView Advanced Charts licence (optional)

**Status:** open (optional; the app works without it, D-026)

For the full TradingView chart (drawing tools, indicators, saved layouts),
apply for the free Advanced Charts licence at
https://www.tradingview.com/advanced-charts/ with the GitHub account that
should get access to the private `tradingview/charting_library` repository.
The library may not be committed to this public repository; once access is
granted, give the build a read token for that repository (for example
`TV_CHARTING_LIBRARY_TOKEN`) and the web app will switch its chart to it.
