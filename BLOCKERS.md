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

**Status:** optional (2026-10-06). Not needed to launch: Phoenix's public
builder onboarding API enables the program's PDA traders with no grant, and
it is now the default (`DECISIONS.md` D-037). The request below would only
make onboarding happen inside the open itself, without depending on the API.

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

## B-005 Program deploy keypair, multisig and deploy

**Status:** open (only needed to deploy). The deploy is scripted and was
rehearsed end to end on a local validator with a real Squads multisig
(D-039). Nothing has been deployed to mainnet.

The program id `i7AHKM62Pzuxq1sAPQ3dDFVcG441BWxSXoejJcHWPpc` comes from a
keypair generated in the development container (git-ignored, not
recoverable). What I need from you:

1. **A program keypair**, kept offline, and the code pointed at it (then
   run the tests and commit):

   ```sh
   solana-keygen new -o keys/ramphub_perp-keypair.json
   scripts/set-program-id.sh keys/ramphub_perp-keypair.json
   scripts/test-program.sh && pnpm -r test
   ```

2. **A Squads multisig** (https://app.squads.so), ideally with a time lock
   (for example 24 hours). Use its **vault** address (Squads: Settings), not
   the multisig account; the script refuses the latter.
3. **A deployer keypair** with about 3 SOL. The deploy holds roughly
   2 × 1.3 SOL while it runs; most of that stays as the program's rent.
4. Docker (for the verifiable build) and solana-verify:
   `cargo install solana-verify --version 0.5.2 --locked --root .tools/solana-verify`.

Then, from a clean commit that is pushed:

```sh
# Dry run: checks everything, prints every command, signs nothing.
scripts/deploy/deploy.sh --config config/mainnet.json \
  --program-keypair keys/ramphub_perp-keypair.json \
  --deployer <deployer keypair> --multisig <Squads vault>
# The deploy (your decision; mainnet needs the typed confirmation):
RAMPHUB_MAINNET_DEPLOY=<program id> scripts/deploy/deploy.sh ... --execute
```

The script stops at step 6. Send the vault about 0.01 SOL, import the
printed base58 into Squads (Transaction Builder → Add instruction → Import
base58 encoded tx), approve and execute, then re-run the script to confirm.
Commit the lookup table it writes into `config/mainnet.json`.

Note: SBPF v0 deploys are still allowed on mainnet, but SIMD-0500 (pending)
will disable them. Deploy before it activates, or switch to a tested SBPF v3
build (D-039).

## B-006 TradingView Advanced Charts licence (optional)

**Status:** open (optional; the app works without it, D-026)

For the full TradingView chart (drawing tools, indicators, saved layouts),
apply for the free Advanced Charts licence at
https://www.tradingview.com/advanced-charts/ with the GitHub account that
should get access to the private `tradingview/charting_library` repository.
The library may not be committed to this public repository; once access is
granted, give the build a read token for that repository (for example
`TV_CHARTING_LIBRARY_TOKEN`) and the web app will switch its chart to it.

## B-007 Mainnet smoke test (needs your approval; never run without it)

**Status:** ready, waiting for your approval and for B-005.

**Amount:** 15 USD of USDC (hard limit 20 USD in the script), plus about
0.05 SOL for account rent and fees (most of the rent is not returned:
Phoenix's trader and conditional-order accounts stay open).

**Purpose:** one small protected trade through every step a user goes
through, on real Phoenix: open a 2x SOL long with a stop 8% below, step down
to 1.5x, step up to 2.5x (by editing the curve, so it does not depend on the
market moving), check that a rebalance with nothing to do is refused, close,
and collect the tips. Rehearsed end to end on the local Phoenix exchange
(D-027): 15 USD in, 0.035 USD spent on fees and spread, 0.032 SOL on rent and
fees.

**Before it can run (all yours to do):**

1. B-005: deploy the program with your own keypair (the repository never
   deploys to mainnet), then `init-config` and `create-lookup-table` with
   `ramphub-admin` (`config/mainnet.json`, simulate first, then `--send`),
   and put the lookup table in `config/mainnet.json`.
2. A wallet you control holding at least 15 USDC and 0.1 SOL. Its keypair
   file stays on your machine; nothing in this repository asks for or stores
   it.

**Commands:**

```sh
cd apps/admin
# Check what Phoenix's onboarding API would have your wallet sign (sends nothing):
pnpm exec tsx src/cli.ts smoke --config ../../config/mainnet.json \
  --keypair <your-wallet-keypair.json> --usd 15
# Run every step for real (spends up to 15 USD):
pnpm exec tsx src/cli.ts smoke --config ../../config/mainnet.json \
  --keypair <your-wallet-keypair.json> --usd 15 \
  --send --approve-usd 15
```

The first step onboards the trade's Phoenix trader through Phoenix's public
API (D-037), so this also confirms that route on mainnet. Use
`--onboarding flight` or `delegated` instead only if Phoenix grants B-003.

**Option without real USDC:** Phoenix is not on devnet, but its beta
deployment runs on mainnet with test USDC (`DPTSTVhvfzQhY8pAJL5EeqfZxf9aNKTmHErfG4R3Z1SE`,
minted by Phoenix). The beta build is ready (D-041): `PHOENIX_ENV=beta` with
the deploy script builds and deploys the program for the beta under its own
program id, and the same variable points the admin tool at it. The exchange
keys come from `ramphub-admin exchange-keys`. What it still needs from
Ellipsis Labs: test USDC, and onboarding of the policy traders on the beta
(it is gated, and the public onboarding API serves production). Then the
smoke test costs SOL fees only (D-036). Ask them alongside B-003.
The script prints each step's signature, leverage and equity, and at the end
the USDC and SOL spent.

## B-008 GitHub Actions does not start on your personal private repositories

**Status:** open (2026-10-06). CI is written and passes locally (D-038); its
first run on GitHub waits on this.

The first CI run (run 37476284816, commit 52af28b) ended in
`startup_failure` with zero jobs and the placeholder workflow `BuildFailed`,
before any step ran. Your other personal private repository
`jerrynoah96/bep20-token` has failed the same way since 2026-09-26, while
the CredFluid organisation's repositories run normally, so the cause is the
personal account, not the workflow file (actionlint and shellcheck pass).
That pattern is commonly a billing state: private-repository minutes used up,
a spending limit of 0, or a failed payment.

**What I need:** check https://github.com/settings/billing (Actions usage,
spending limit and payment method) and fix whichever applies. Alternatives:
transfer the repository to the CredFluid organisation, or make it public.

**Then:** re-run the workflow from the Actions tab, or push any commit.
Nothing in the code changes. To use your own RPC for the real-Phoenix job,
add the repository secret `PHOENIX_MAINNET_RPC_URL`.

## B-009 Turn on Google sign-in in Privy's dashboard

**Status:** resolved (2026-11-07): Google is on, and
`e2e/login.spec.ts` reaches Google's sign-in on desktop and phone. Before
launch, add the real site's domain to the allowed domains (step 3).

The app uses your Privy app
`cmw0qijeb00gg0gjt4gvn8mgs` (D-055). Privy loads it, but answers "Login with
Google not allowed" when someone clicks "Continue with Google", so the
button shows "Google sign-in isn't turned on for this app yet".

**What I need, at https://dashboard.privy.io (that app):**

1. Login methods: turn on **Google**.
2. Embedded wallets: turn on **Solana** wallets.
3. Allowed domains: `http://localhost:3000` for local testing, and the real
   site's domain before it goes live.

**Then:** nothing in the code changes. Check it with
`cd apps/web && npx playwright test e2e/login.spec.ts`: "Continue with Google
goes to Google's sign-in" passes instead of skipping. Hosting needs
`NEXT_PUBLIC_PRIVY_APP_ID` in the build environment (`apps/web/.env.example`).
