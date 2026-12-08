# Decisions

Every non-trivial decision, why it was made, and the alternatives rejected.
Newest entries are appended at the bottom.

## D-001 On-chain framework: Pinocchio, not Anchor

**Decision:** write the `ramphub_perp` program with Pinocchio 0.9.3.

**Why:**

- The Phoenix Rise CPI surface (`phoenix-rise` with the `cpi` feature) is built
  on Pinocchio: its typed wrappers (`ix::cpi::phoenix::PlaceMarketOrder`,
  `PlacePositionConditionalOrder`, `PhoenixDeposit`, ...) take
  `pinocchio::account_info::AccountInfo` and expose `invoke_signed` with
  Pinocchio `Signer` seeds. All three official on-chain CPI examples
  (`example-program`, `close-position-and-withdraw`, `trader-onboarder`) are
  Pinocchio programs.
- Anchor uses `solana_program::AccountInfo`, which is a different type. Using
  the Rise wrappers from Anchor would need unsafe conversions or re-encoding
  every Phoenix instruction by hand, which is exactly what the brief forbids.
- Compute budget matters: a rebalance performs a market order plus conditional
  order maintenance plus margin reads in one transaction. Pinocchio has no
  per-account deserialization overhead.

**Rejected:** Anchor 0.31+ (IDL generation and account constraints are
convenient, but the AccountInfo type mismatch with the Rise CPI helpers and the
compute overhead outweigh them). We hand-write a JSON IDL-style description of
the instructions for the TypeScript client instead.

## D-002 Solana toolchain

**Decision:** Agave 4.2.2 release binaries with `cargo-build-sbf` 4.1.0 and
platform-tools v1.54 (rustc 1.89 for `sbpf-solana-solana`).

**Why:** the Rise crates require Rust 1.89 and edition 2024; platform-tools
v1.54 is the first line that ships a matching SBF rustc. The Rise
`example-program` builds cleanly with this toolchain (verified, 189 KB `.so`).
The binaries were taken from the Agave GitHub release because
`release.anza.xyz` is not reachable from the development environment.

## D-003 Rise crates from crates.io, pinned

**Decision:** depend on `phoenix-rise`, `phoenix-rise-litesvm-test` and friends
at an exact version from crates.io (`=0.6.12`, `=0.9.0` since D-054) instead of a
path to a Rise checkout.

**Why:** reproducible builds for anyone cloning the repository; exact pins
protect against layout changes in a fast-moving SDK. Upgrading is a one-line
change followed by the integration suite.

## D-004 Repository layout

Monorepo with a Cargo workspace (`crates/`, `programs/`, `apps/crank` helpers)
and a pnpm workspace (`packages/`, `apps/`). Shared curve-math test vectors live
in `test-vectors/` and are consumed by both the Rust and TypeScript test suites.

## D-005 Commit identity and signing

Commits are authored and committed as `jerrynoah96 <newcreationjerry96@gmail.com>`
(the email on the GitHub account, confirmed through the GitHub API) using a
repository-local git config. The development container's global config signs
commits with a key registered to a different identity, which would show as
unverified under this author, so commit signing is disabled in the repository
config.

## D-006 Program-owned Phoenix trader per policy

**Decision:** every policy gets its own trader authority PDA
`[b"authority", policy]`. Its Phoenix cross-margin parent account
(`trader_pda_index = 0`, `subaccount_index = 0`) is only the deposit and
withdrawal landing account. The position lives in an isolated child subaccount
(`subaccount_index = 1`, `max_positions = 1`) that is synced from the parent.
Collateral is deposited straight into the child (the Rise transaction builder's
`IsolatedCollateralFlow::Deposit` path); closing sweeps it back with
`TransferCollateralChildToParent` and withdraws from the parent. This mirrors
the Rise `register_subaccount_sync_transfer_and_market_order` and
`close_subaccount_position_and_sweep` examples. The child is registered with
`disable_collateral_sweep` so nobody can move its collateral to the parent
between steps (Phoenix allows permissionless child-to-parent sweeps
otherwise).

**Evidence from Rise:** the typed CPI wrappers in `phoenix-rise-ix::cpi` write
explicit signer flags (`write_account(.., is_signer = true)` for the trader
slot) and expose `invoke_signed`, so a PDA can sign every trader action through
Pinocchio seeds. `RegisterTrader` only requires the payer's signature (the
trader authority is a read-only, non-signer account), so the program can create
the PDA's trader accounts.

**Rejected:** using the owner's own wallet as the Phoenix trader with the
program as `position_authority` (fails the "program-owned isolated account"
requirement and mixes Ramphub positions with the user's other Phoenix
activity); one shared program trader for all policies (no isolation).

## D-007 Phoenix onboarding for PDA traders

Phoenix creates new traders without trading capabilities; something with
onboarding rights must enable them (the local fixture does it with the exchange
admin's `SetTraderCapabilities`; mainnet uses invite codes, referral activation,
builder onboarding, or Flight onboarding). Options for a PDA authority, all of
which work because the authority never has to sign off-chain:

1. **Flight `onboard_trader` (preferred).** The Ramphub Perp Flight builder
   sets its onboarder signer to the program PDA `[b"onboarder"]`
   (`set_onboarder_signer`). `create_policy` then CPIs Flight `onboard_trader`
   signing with that PDA, so onboarding is atomic and permissionless.
2. **Phoenix builder onboarding API** (`/v1/exchange/build-register-ixs` +
   `send-register-ixs`): the trader authority is just a public key, so the
   frontend can register and onboard the derived PDA before `create_policy`.
3. **Delegated trader-onboarding permission** granted by Phoenix's risk
   authority to the program PDA (`OnboardTraderDelegated`, as in the Rise
   `trader-onboarder` example).

`create_policy` supports all three through `VenueParams::onboarding`:
`ONBOARD_NONE` (attach: the parent exists and is ready, path 2 or an earlier
policy), `ONBOARD_DELEGATED` (path 3: the program registers the parent with
`max_positions = 32`, the smallest cross-margin size the Phoenix API accepts,
then calls `SetTraderCapabilitiesDelegated` signed by `[b"onboarder"]`) and
`ONBOARD_FLIGHT` (path 1: Flight `onboard_trader` signed by the same PDA,
which creates and enables the parent). The onboarder PDA can only ever enable
the parent of the policy being created (its key is derived from the policy's
authority). Integration tests cover attach and delegated onboarding on the
fixture; the Flight path needs a Phoenix permission for Flight's onboarding
authority under the market authority whose bit Rise does not publish, so it
is unit-tested byte for byte against the Rise builder only. The precise
request to Ellipsis Labs is in `BLOCKERS.md` (B-003).

**Update (2026-10-06, D-037):** path 2 needs nothing from Ellipsis Labs and
is now the default. Paths 1 and 3 remain supported as optional
improvements.

## D-008 Canonical price source and staleness

The program reads the mark price from Phoenix's `PerpAssetMap`
(`PerpAssetMetadata::oracle_price().mark_price.price`, a `TicksAtSlot`) for the
policy's asset id, the same mark price Phoenix uses for margin. A price is
rejected as stale when `current_slot - price.slot > config.max_price_age_slots`.
The off-chain market data API (`perp-api.phoenix.trade`) is only used by the
frontend for display and is never trusted by the program. The mainnet snapshot
in the Rise fixtures shows the mark price updated within one slot of the
snapshot slot.

## D-009 Equity and position reads

- **Equity** = collateral + unrealized PnL + unsettled funding of the isolated
  child account, read through Hawkeye `ViewMargin` CPI return data (the
  canonical Phoenix view program used by the Rise examples). Phoenix keeps
  collateral in its global trader index arenas rather than the trader account,
  so recomputing it locally would duplicate Phoenix's margin engine.
- **Position size** is read directly from the child trader account
  (`phoenix_rise::accounts::trader::Trader::positions()`), which is cheaper than
  a second Hawkeye call.

## D-010 Liquidation model used for curve safety

From `phoenix-rise-math`: initial margin = notional / max leverage of the
leverage tier, maintenance margin = `risk_factors[0]` (bps, 5000 on mainnet)
times initial margin. A position with leverage `L` sized at price `S` is
liquidated (long) at `S * (1 - 1/L) / (1 - mmr)` where
`mmr = risk_factor / max_leverage` is the maintenance margin as a fraction of
notional (short: `S * (1 + 1/L) / (1 + mmr)`). Mainnet values from the bundled
`PerpAssetMap` snapshot (slot 428272682): SOL 15x, BTC and ETH 20x, risk factor
5000 bps for all three. Minimum order size is one base lot.

## D-011 Fee schedule used for fee-enabled test vectors

Phoenix's public market API sample bundled with Rise (`rust/types/src/market.rs`,
slot 396561188, ETH market) reports `takerFeeMicro = 200` and
`makerFeeMicro = 0`, i.e. a 2 bps taker fee and no maker fee. Resizes are market
orders, so the fee-enabled vectors charge 2 bps on every resize. The rate is a
vector input so it can be updated without code changes when Phoenix changes its
schedule (the live value is not reachable from the development environment).

## D-012 Step receipts are events, not PDAs

A `StepReceipt` PDA costs about 0.0017 SOL of rent per step (around 115 bytes
plus account overhead). A protected trade can take dozens of steps, and the
rent would have to come from the owner's tip vault, which is a large share of a
$100 position. Every step is instead emitted as a 128-byte `StepEvent` through
a self-CPI (`emit_event`, signed by the `[b"__event_authority"]` PDA), so it
lands in the transaction's inner instructions. Unlike `sol_log_data`, inner
instruction data cannot be truncated when Phoenix fills the 10 KB log buffer.
The indexer reads these events; the frontend falls back to
`getSignaturesForAddress(policy)` plus `getTransaction` when the indexer is
down. The policy account keeps the latest state (multiplier, position, equity,
step counter) for direct reads.

**Rejected:** receipt PDAs (rent), plain program logs (can be truncated),
a ring buffer of recent steps inside the policy (rent for every policy, and
history would still be incomplete).

## D-013 Venue abstraction with an in-program simulated exchange

All exchange interaction goes through `venue::Venue`, with two compile-time
implementations sharing one interface: Phoenix (default) and a simulated
exchange (`--features stub-venue`) that lives inside the program. The stub
models exactly the behaviour the program relies on: mark price with its slot,
isolated collateral in a token vault, IOC orders at the mark with limit
prices, reduce-only, partial fills (liquidity cap), an initial-margin check on
risk-increasing orders, and a native stop/take-profit anyone can trigger
(standing in for Phoenix's conditional-order executor). It lets the whole
instruction set, including fixture scenarios A to E, run in LiteSVM without
the Phoenix binaries (B-001). The stub build is written to
`target/deploy-stub/`; the deploy script only ever builds without the feature.

**Rejected:** a separate mock Phoenix program (would invent Phoenix account
layouts, which the brief forbids); testing only pure functions (would leave
account validation, PDAs, tips and token flows untested).

## D-014 Interpretation of per-zone curve safety

The brief's rule is implemented literally and conservatively (see
`crates/curve-math/src/safety.rs`): a zone's position is assumed sized at the
zone's most favourable price `S` with leverage already drifted to the band
edge `m * (1 + band)`; its Phoenix liquidation price must be at least the
safety margin beyond the zone's next adverse boundary `A`. `S` is the far edge
of the zone: the buffered release price `P * (1 + buffer)` for a down zone
(the latched multiplier persists up to there), the next up checkpoint for the
start and up zones, or the take-profit for the last zone; with no take-profit
the top zone is checked in relative form (a margin-sized gap from any price
must not liquidate). Multipliers are not required to be monotonic; the
effective multiplier is always the minimum of all applicable values.

**Update (REVIEW.md H-1):** when the start zone is the top zone (no up
checkpoint and no take-profit), the relative form never looked at the stop.
A 15x long with its stop 50% away passed although it liquidates about 3%
below entry. The start zone is now sized at the entry price when it has no
far edge, so it is checked against the first down checkpoint or the stop.
The last up zone keeps the relative form: its adverse boundary is its own
near edge, where a step up sizes it. Three of the 250 random differential
cases changed verdict (shorts that liquidated before their first step down).
The web app's "Use Nx" fix now offers the highest leverage whose rebuilt
preset passes (`maxSafeStart`). A lower leverage can add boost levels that
widen the start zone, so the old per-zone hint could take two clicks.

The fixture market is frictionless (no fees, no funding, liquidation at zero
equity, the brief's fixture world). Under those assumptions the fixture curve
passes with the default settings (band 10%, buffer 50 bps, margin 2%) and
setting the start zone to 15x is rejected because its liquidation price
(96.76) falls inside the next zone (95 to 97), with a suggested 11.7x. With
real Phoenix maintenance margin (for example SOL: 15x max, 50% maintenance
factor) the same curve is rejected in the start zone with a suggested 8.4x;
the frontend's presets are generated per market so they always pass.

## D-015 Admin bootstrapping

`initialize_config` only succeeds when signed by the program's upgrade
authority (read from the programdata account), so nobody can front-run the
config after deployment. The admin can change the Flight fee (capped at
10 bps), the staleness threshold and a pause flag that only blocks
`create_policy`; rebalances, curve edits, closes and tip withdrawals are never
pausable.

## D-016 Native floor: one position conditional order at 100%

**Decision:** the stop-loss and take-profit are a single Phoenix
`PlacePositionConditionalOrder` on the isolated child with `size_percent = 100`,
an IOC stop leg and an IOC take-profit leg, each with an execution price
`max_slippage_bps` beyond its trigger. The Rise SDK documents this shape as the
full-position TP/SL ("both triggers share one position conditional and cancel
together when one executes"). The child's conditional-orders account
(`["conditional_orders", child]`, capacity 8 like the Rise default) is created
by `create_policy`.

Every resize, curve edit and close cancels every active conditional order of
the market and places a fresh one, instead of trusting that a percent-sized
order follows later size changes. That costs two extra CPIs per resize but
cannot leave part of a grown position unprotected. Phoenix's executor fires the
order without any Ramphub Perp involvement; the next `rebalance` records
`FloorHit` or `TakeProfitHit` and hands the policy to its owner.

**Rejected:** the legacy `PlaceStopLoss` account (deprecated since Rise 0.6.4
and scheduled for removal); fixed-lot conditional orders (would need a resize
on every step anyway and expose a window if one were missed).

**Verified on the live binaries (2026-10-02):** cancelled slots are reused
(`repeated_resizes_reuse_conditional_order_slots` performs 12 replacements on
an 8-slot account) and the executor closes 100% of the position after a step
(`native_stop_closes_without_the_crank_and_the_owner_withdraws`). The order is
encoded in place rather than through the Rise CPI wrapper (D-021).

## D-017 Collateral path and late withdrawals

Owner USDC -> authority USDC ATA (owner-signed SPL transfer) -> Ember deposit
-> authority Phoenix-token ATA -> Phoenix deposit into the child, all signed by
the authority PDA, in `create_policy`. Closing reverses it: sweep child to
parent, withdraw `min(free, withdrawable)` from the parent (Hawkeye
`ViewMargin`), approve Ember and convert back to USDC, then transfer every
unit to the owner's USDC account. The authority's ATAs are created
idempotently with the owner as payer and are only ever spent by the program
towards the owner.

Phoenix does not queue a withdrawal made within its deposit cooldown: it
rejects it (found on the live binaries; the fixture's cooldown is 150 slots,
mainnet's was 0 at slot 452732337). `close_policy` therefore reads the
cooldown from the global configuration and the traders' last deposit slots
and, while it runs, closes the position, cancels the floor and sweeps the
child but leaves the collateral in the parent. It is re-runnable on a closed
policy: it forwards whatever can be withdrawn (event action `Withdraw`) and
fails with `WithdrawalPending` while the cooldown still runs, or
`NothingToDo` when there is nothing left. Funds can only ever go to the
recorded owner.

## D-018 Phoenix venue validation and known limits

Accounts the program reads are pinned: Phoenix, Hawkeye, Ember and the ATA
program by id; the global configuration and log authority by mainnet address;
the perp asset map, first arena accounts, canonical mint, global vault and
withdraw queue against the global configuration; USDC and the canonical mint
against the Ember state; the market by locating its orderbook in the perp
asset map; parent, child and orderbook against the policy. Accounts that are
only forwarded (spline, other arenas) are validated by Phoenix. The perp asset
map is read in place at offsets derived from the Rise layouts and checked
against the Rise views on a mainnet snapshot in unit tests (the Rise iterator
copies 1.6 KB per market, too much for the SBF stack budget).

Known limits, tracked for M10:

- The market maximum leverage is the first leverage tier's. Phoenix lowers it
  for positions above `tier0_upper_bound`; such an increase would be rejected
  by Phoenix (the step fails and is retried) rather than over-leveraging.
- `create_policy` and `close_policy` carry 30+ accounts, so mainnet
  transactions need an address lookup table (the crank and frontend build one
  per market).

## D-019 Flight routing and the protocol fee

When the admin enables Flight, every market order of `create_policy`,
`rebalance` and `update_curve` goes through Flight
`proxy_instruction_with_fee_override` with the config's fee (capped at
`MAX_FLIGHT_FEE_BPS` = 10 bps), so the protocol fee is charged on fills and
credited to the configured builder trader account; the builder's own
registered fee is never used, so the builder authority cannot raise what users
pay. These instructions fail with `FlightRequired` when the tail omits Flight,
and the Flight accounts must match the config (the crank cannot redirect the
fee). `close_policy` accepts Flight but never requires it: exiting never
depends on the builder. The native floor and take-profit are placed directly
on Phoenix, never through Flight, so they keep working whatever happens to
the builder.

`phoenix-rise` has no CPI wrapper for Flight, and its builders allocate and
derive PDAs at run time, so the program encodes the proxy and
`onboard_trader` instructions in place (`venue/phoenix_flight.rs`); unit tests
compare every byte and account with the Rise builders. Routing adds one CPI
level (program, Flight, Phoenix, Phoenix log), within Solana's limit.

## D-020 Flight fees are waived during Phoenix's deposit cooldown

Flight charges the builder fee after the fill by moving collateral from the
trader to the builder (`TransferCollateral`), which Phoenix refuses within
the deposit cooldown. With any cooldown, a Flight-routed `create_policy`
always failed (the deposit is in the same transaction) and so would every
step down in a position's first minute. The venue therefore routes an order
through Flight only when neither trader is within the cooldown and places it
directly on Phoenix otherwise; the tail must still carry the configured
Flight accounts, so a crank cannot use this to avoid the fee. Mainnet had no
cooldown at slot 452732337, so in practice only the fixture is affected.

**Rejected:** failing the order (a fee would block risk reduction);
deferring the deposit to a second transaction (the open would no longer be
atomic).

## D-021 Phoenix instructions the program encodes itself

The program uses the typed `phoenix-rise` CPI wrappers wherever they are
correct. `PlacePositionConditionalOrder` is the exception: in 0.6.12 the
wrapper writes eleven fixed accounts but reports
`PLACE_POSITION_CONDITIONAL_ORDER_MIN_ACCOUNT_COUNT` (ten) to the invoke, so
the system program is dropped and Phoenix fails with `Failed to load account
in loader`. A scan of every wrapper's declared count against the accounts it
writes found no other mismatch among the instructions the program uses.
`venue/phoenix_conditional.rs` encodes the instruction in place; unit tests
compare it byte for byte with the Rise builder, and
`tests/phoenix_probe.rs` shows the builder's order succeeding directly. The
wrapper can be used again once Rise fixes the count (worth reporting to
Ellipsis Labs).

## D-022 The integration fixture is gated like mainnet

The Rise localnet fixture's exchange status is `0b1000_0001`; mainnet's is
`0b1000_0011`. With bit 1 clear, `RegisterTrader` creates a cold trader with
every capability and `SetTraderCapabilitiesDelegated` is refused; with it
set, a registered trader can only place orders and needs onboarding before
it can deposit, withdraw or increase risk (`tests/phoenix_probe.rs`). The
harness sets bit 1 so the program is tested against mainnet's rules, and the
delegated onboarding path stops after registering on an exchange that has
already made the new trader ready.

## D-023 Local cluster for the simulated venue

The browser demo, the crank and indexer end-to-end tests and the Playwright
suite run on `solana-test-validator` with the stub-venue build deployed as an
upgradeable program (so its upgrade authority can initialize the config like
a real deployment). `apps/localnet` creates a mock USDC mint and SOL, BTC and
ETH stub markets with Phoenix's tick sizes, lot decimals, leverage,
maintenance and taker fee, starting at Phoenix's live mark prices when
reachable. A price feed re-publishes prices every two seconds (the program
rejects stale ones) and, after every change, fires any native floor the
price crossed, standing in for Phoenix's conditional-order executor. Price
moves and the faucet go through a control API bound to 127.0.0.1, which the
dev frontend and the browser tests call; all writes are serialized through
the feed so a refresh never overwrites a new price.

**Rejected:** cloning Phoenix into the local validator (its oracle, spline
and maker accounts need Phoenix's own authorities to move prices, and
mainnet's exchange is gated); a devnet deployment (Phoenix has no devnet
environment in the Rise SDK).

## D-024 Indexer storage and sync

The indexer stores policies (latest decoded state) and steps (append-only,
keyed by policy and step index) in SQLite through Node's built-in
`node:sqlite`, so it needs no native module. Each sync lists the program's
policies with `getProgramAccounts` and reads each policy's new signatures
from a per-policy cursor, decoding step events from the confirmed
transactions' inner instructions with the same SDK code the frontend uses
when the indexer is down. The service is read-only, holds no keys and binds
to 127.0.0.1 by default.

## D-025 Admin tooling simulates by default

`ramphub-admin` and `scripts/admin/configure-flight.sh` only simulate their
transactions unless `--send` is given, and validate `config/<cluster>.json`
against the program's own limits before building anything. The deployer's
powers are limited by the program (D-015, D-019): the fee (at most 10 bps),
staleness, Flight routing and pausing new policies; none of it touches user
funds.

## D-026 Trading terminal chart and its data

The trade screen is a single-page terminal (ticker, candlestick chart, order
ticket, positions panel) in the style traders already know from perp DEXs.

- **Library:** TradingView Lightweight Charts (Apache-2.0, npm). The leverage
  curve is drawn on it: stop, take-profit and checkpoints as price lines
  (stop and take-profit draggable), zones as shaded bands. Rejected for now:
  TradingView Advanced Charts, which gives the full TradingView UI (drawing
  tools, indicators) but needs an approved licence and may not be committed
  to a public repository (B-006); the TradingView embed widget, which only
  shows TradingView's own symbols and cannot draw the curve.
- **Data:** live everywhere. Phoenix's public candles (`/v1/candles/{symbol}`,
  1m to 1d, with USD volume) give the history, display only; the program
  never reads them. On the local network the simulated markets follow
  Phoenix's live mark price on every 2 s refresh (`ramphub-localnet up
--live`, used by `dev-local.sh`), so the chain, the crank and the chart see
  the real market. The chart shows Phoenix's candles up to the bucket where
  the cluster's own prices begin (control API `/history`, which is what the
  program saw) and the local candles after it, with Phoenix's volume for the
  same buckets. Test controls (control API `/price`, `/path`) hold a market
  at a chosen price to force a step down, step up or pullback; `/live` hands
  it back. If Phoenix does not answer, the market holds its last price;
  `--noise` random-walks instead, for offline use.
- **Scale:** the price scale follows the candles; "Fit zones" stretches it to
  show the stop, take-profit and every zone, which flattens the candles, so
  it is off by default.

## D-027 A local Phoenix exchange mirrored from the live market

Trading on Phoenix itself means mainnet (gated for program-owned traders,
B-003, and real funds, which need the owner's approval). Locally, the app,
crank and indexer instead run against Phoenix's real programs:

- **Exchange:** `phoenix-localnet snapshot` (crates/phoenix-localnet) builds
  the Rise localnet exchange with Phoenix, Ember, Hawkeye and Flight dumped
  from mainnet, plus the program, in LiteSVM exactly as the integration tests
  do, and writes the accounts for `solana-test-validator --account-dir`. It
  applies mainnet's settings where the fixture differs: gated, no deposit
  cooldown, mainnet's first leverage tier and maintenance factor (read from
  Phoenix's markets view at start). The fixture's tick sizes stay (finer than
  mainnet for SOL and ETH). It removes the fixture's spline makers, grants the
  program's onboarder PDA Phoenix's onboarding permission (what Ellipsis Labs
  would grant, B-003) and a local executor the stop-loss permission, builds
  at today's clock (Phoenix accrues funding per interval from its stored
  timestamps), and skips LiteSVM's feature accounts and standard programs so
  the validator keeps its own.
- **Live data:** `ramphub-localnet up --venue phoenix` streams Phoenix's
  WebSocket (`marketStatsV2`, `orderbook`) and `phoenix-localnet mirror`
  writes, every 2 s per market, the live mark and oracle prices
  (`update_oracle_prices_with_ordering`) and the top 15 levels of the live
  book as the fixture maker's orders (cancel all, multi limit order). Phoenix
  computes its own mark from them (oracle, perp price and clamped book mid),
  matches traders against the copied book with its own engine, fees and
  margin, and accrues funding itself. Test controls hold a market at a price
  and shift the whole live book with it.
- **Executor:** Phoenix runs the conditional-order executor on mainnet; the
  mirror plays it locally, submitting only what Phoenix accepts in
  simulation.
- **Rejected:** forking mainnet state (surfpool or `--clone`): the exchange is
  gated for our traders and a fork freezes the book and oracle, which only
  Phoenix's keys can update; simulating a book in the stub venue: real
  matching and margin are the point.

## D-028 The native stop's execution bound, and a crank backstop

Found on the local Phoenix exchange (D-027): Phoenix executes a triggered
position conditional order as an immediate-or-cancel order that must fill
in full within its execution price. The floor used the trade slippage bound
(1% past the trigger), so a gap of more than 1% through the stop left the
position open (`IOC order does not meet minimum requirements`).

- The stop leg's execution price is now 50% past the trigger
  (`FLOOR_SLIPPAGE_BPS`): the floor's job is to get out, and an unfilled stop
  is worse than a poor fill. The take-profit keeps the policy's slippage
  bound; missing it on a gap leaves a winning position open.
- Backstop: when the mark is at or past the stop and the position is still
  open (the floor missed, or no executor ran), `rebalance` closes the whole
  position with a reduce-only order inside the policy's slippage bound,
  cancels the floor, records `FloorHit` and pays the tip. A partial fill
  keeps a floor on the rest and the next rebalance tries again.
- Tests: `native_stop_fills_after_a_gap_past_the_trade_slippage` fails with a
  1% bound and passes with the new one on the real binaries;
  `rebalance_closes_past_the_stop_when_the_floor_did_not_fire` (real Phoenix)
  and `rebalance_closes_a_position_past_its_stop_when_the_floor_did_not_fire`
  (stub). THREAT_MODEL.md must record that a gap past 50% still leaves the
  floor unfilled until the crank or the owner closes.

## D-029 Positions use the terminal layout; the position chart fits the zones

The position view and the positions list share the trade terminal's grid
and density instead of the earlier card layout, so moving between trading
and managing feels like one product. The position page's top bar carries
the four numbers the brief wants above the fold (your money, leverage now,
zone, if your stop hits now); on phones they wrap to a 2x2 grid under the
title and still fit above the fold at 375x740. Unlike the trade page, the
position chart starts with "Fit zones" on: on an open position the zones,
the stop and the current zone matter more than candle detail. Step markers
on the candles reuse the timeline's wording. A closed trade opens on its
savings report tab. Rejected: keeping the cards (inconsistent with the
terminal), and a separate mobile layout (the grid already stacks).

## D-030 Landing demo before the replay page; first-run tour

The landing page needs "a link to the replay demo", but the replay page is
M8. Rather than link to a page that does not exist, the landing page plays
the brief's fixture curve (scenarios A, B and E) through `curve-math` next
to a normal 10x perp, with a unit test pinning it to the fixture numbers so
the marketing can't drift from the math. The header's Replay link was
removed until M8 lands; M8 should add it back and link the landing demo to
it. Rejected: a static image (can't show the step-by-step), historical
candles on the landing page (that is M8's job and needs a data source).

The first-run tour is three steps anchored to the ticket (`data-tour`
attributes): the curve, the floor and the worst case. It dims the page
around the target but stays non-modal, opens 400 ms after the terminal
loads, is remembered in `localStorage` (`bp-tour-done`) once finished or
skipped, and can be reopened from the ticket. Skipping costs one click,
which the open-trade test counts. Rejected: a tour library (a dependency
for three popovers), a modal tour (blocks the user from trying things).

## D-031 Order book and funding are display-only, from the same sources as candles

The brief wants depth in the market picker. The terminal shows Phoenix's
order book (best 8 levels per side, running totals, spread) in a panel tab,
the dollars within 1% of the mid in the ticker and the market search, and
the latest hourly funding rate. Sources: on a local Phoenix exchange, the
control API's `/book` (the mirrored live book, shifted when a test holds
the price, so it matches what orders fill against); on mainnet, Phoenix's
public read API, routes and shapes taken from the Rise SDK
(`/v1/view/orderbook/{symbol}` with `[price, size]` levels,
`/v1/funding/{symbol}/rates` with `fundingRatePercentage`). The program
never reads any of it. The simulated venue says it has no book rather than
showing invented depth; an unreachable book is explained without blocking
trading. Funding is shown uncoloured because whether it helps depends on
the trader's side.

## D-032 Usability tests run against the local stack, with axe for AA

The M9 acceptance criteria are Playwright tests against the real local
stack (validator, program, crank, indexer, app) rather than mocked pages,
so "the crank steps it down and the floor is resized" is tested end to end
from the browser. A test wallet (Wallet Standard, Ed25519 via WebCrypto)
signs in the page; the control API funds it and moves prices. Each test runs
at 1280x800 and 375x740. Accessibility uses `@axe-core/playwright` with the
WCAG 2.1 A/AA tags on every screen in both themes; the chart canvas is
excluded (its text uses the same tokens as the audited DOM). The first run
found real contrast failures (light theme floor and long colours, white on
the dark theme's red, Sonner's toast text), fixed by adjusting tokens, so
the audit stays in the suite to catch regressions. Rejected: Lighthouse
(slower, page-level score rather than per-violation output), manual
checks only.

## D-033 Indexer re-reads a policy when its cursor is unknown

An RPC that no longer has the transaction saved as a policy's cursor
(pruned history, a reset local ledger) rejects `getSignaturesForAddress`
with `until`, and the indexer then failed every pass, so the frontend fell
back to slower chain reads for good. The indexer now retries that policy
once from the start of its history (step inserts are idempotent), and
records per-policy failures instead of failing the whole pass; a pass fails
only when every policy does. Rejected: dropping the cursor permanently on
any error (a transient RPC error would force a full re-read every time).

## D-034 Replay: real Phoenix history, three accounts, pessimistic candles

The replay page (`/replay`, M8) plays real price history through the
TypeScript curve math (`lib/replay.ts`) for three accounts opened together
with $100 at the same leverage: a normal perp (never resized, liquidated at
Phoenix's maintenance margin), Ramphub with pullback protection off, and
with it on (the preset's pullback, or 1% below the peak capping at 60% of
the starting leverage when the preset has none; none at all without an up
level, which is what arms it).

- **Data:** Phoenix's public candles (`/v1/candles/{symbol}`, 1h and 4h, the
  last 1,000), live; when the API does not answer, a copy saved in
  `apps/web/public/replay/` by `apps/web/scripts/replay-snapshot.mjs` (dated
  in the file and on the page). Display only, as for every API read.
- **Path:** each candle is walked open, adverse extreme, favourable extreme,
  close (a long sees the low before the high), landing exactly on every
  checkpoint, release price, stop and take-profit crossed on the way, where
  the crank and the native floor would act. This is the pessimistic order:
  the stop is never missed inside a candle, and gains are counted only after
  the losses in the same candle.
- **Market settings:** Phoenix mainnet's (SOL/ETH 25x, BTC 40x, 50%
  maintenance, 3.5 bp taker fee on the opening and every resize), so a
  leverage the curve cannot hold safely with the chosen stop is lowered, and
  the page says so. Funding is not modelled.
- Rejected: replaying the local exchange's own history (hours, not weeks);
  close-only paths (miss stops and checkpoints inside candles); a charting
  library for the equity lines (an SVG at the container's width suffices).

## D-035 Compute: a resize and both order updates fit one transaction

Measured on the real Phoenix, Ember, Hawkeye and Flight binaries with
mainnet's settings (no deposit cooldown), SOL market, 2026-10-06
(`every_instruction_fits_one_transaction_with_room_to_spare` in
`tests/phoenix_flight.rs`, which fails above 700,000 units):

| Instruction           | Direct to Phoenix | Through Flight |
| --------------------- | ----------------: | -------------: |
| `create_policy`       |           264,086 |        330,445 |
| `rebalance` step down |           167,597 |        232,352 |
| `rebalance` step up   |           165,426 |        230,357 |
| `close_policy`        |           202,241 |        261,544 |

A resize places the market order, cancels the previous floor and places
the new position conditional order (stop and take-profit) in one
instruction, so the floor is never missing between transactions. The
largest case uses a quarter of the 1,400,000-unit transaction limit; the
clients request 1,000,000 units (the crank simulates and sets the limit from
the simulation). No split is needed, so none is implemented; the brief's
fallback ordering (place the new floor before cancelling the old) would only
matter if Phoenix's costs grew several times over.

## D-010 and D-011 refreshed with live parameters (2026-10-06)

Phoenix's public markets view now reports a 3.5 bp taker fee
(`takerFee 0.00035`) on SOL, BTC and ETH, a first leverage tier of 25x
(SOL, ETH) and 40x (BTC), and a 50% maintenance factor on all three. The
liquidation model of D-010 is unchanged; the program and frontend read the
tier and factor from Phoenix's perp asset map and markets view at run time,
and the presets are built per market (D-014). The fee-enabled curve-math
vectors keep their 2 bp rate (a vector input documented in their file, D-011)
because they pin the hand-calculated expectations; the frontend, crank,
replay and local exchange use the live 3.5 bp.

## D-036 The mainnet smoke test is the admin tool's `smoke` command

`ramphub-admin smoke` (apps/admin/src/smoke.ts) runs one small protected
trade through open, step down, step up, a refused no-op rebalance, close and
tip withdrawal, against whatever cluster its config file names. The steps
down and up are owner curve edits (the starting leverage goes 2x, 1.5x,
2.5x), so the test exercises reduce-only and increase orders and the floor
replacement on Phoenix without waiting for the market to move.

Guards: at most 20 USD (`MAX_SMOKE_USD`, unit-tested); leverage at most 3x on
every curve, each validated against the market's live risk parameters before
anything is sent; it simulates unless `--send`; on mainnet `--send` also
needs `--approve-usd` equal to the amount. The trader's keypair is a file on
the operator's machine, read at run time, never stored. The close is retried
while Phoenix's deposit cooldown holds the collateral back (D-017).

Rehearsed on the local Phoenix exchange (D-027), which now writes
`.localnet/cluster.json` for the admin tool. The SDK's send and simulate
helpers gained address lookup tables, which mainnet's Phoenix transactions
need.

**Devnet:** checked 2026-10-06, Phoenix is not on devnet: neither the
production program (`EtrnLz…`) nor the beta deployment Rise knows
(`PHOENIX_ENV=beta`, program `phDEVv4…`) exists there. The beta runs on
mainnet with a test USDC mint (`DPTST…`, minted by Phoenix), so a smoke run
there would spend only SOL fees; it would need a program build pointed at the
beta addresses (the on-chain constants are production's) and access from
Ellipsis Labs, listed as an option in BLOCKERS.md B-007.

Rejected: a separate script with its own builders (would drift from the
tooling the deployer already uses); waiting for real price moves (slow and
not repeatable); running it from CI (it spends real money; only the owner
runs it).

## D-037 Onboarding through Phoenix's public builder onboarding API by default

Mainnet Phoenix is gated: its global configuration's status byte has the
gated bit set (read live at slot 453,894,409), and on a gated exchange
Phoenix registers a new trader with only the order-placing capabilities, not
deposit, withdraw or risk increase (`registration_on_the_fixture_and_on_a_gated_exchange`;
Rise `capabilities.rs` calls deposit, withdraw and market orders
`REQUIRED_TRADER_CAPABILITIES`). Something holding Phoenix's onboarding
permission must enable each new trader.

Phoenix's public API does that for anyone: `/v1/exchange/build-register-ixs`
then `send-register-ixs` ("register and onboard a trader without a referral
code", Rise README "Onboarding Paths"). No key or approval is needed; the
trader authority is only an address, the fee payer signs first, and
Phoenix's onboarding key signs after validating and simulating. Asked
read-only (2026-10-06) to build for one of the program's PDAs, the API
returned `register_trader` (32 positions, PDA index 0, subaccount 0) and
`set_trader_capabilities_delegated` enabling all six capabilities, signed by
Phoenix's onboarding key: the same two steps the program's own delegated
path performs. So no grant from Ellipsis Labs is needed to launch.

- **Flow:** the app (and `ramphub-admin smoke --onboarding api`) asks the
  API for the policy authority's parent trader, checks the answer
  (`checkOnboardingResponse` in the SDK: only those two Phoenix instructions,
  for that trader, with the fee payer signing only as the registration's
  payer and every capability switched on), has the wallet sign without
  sending, posts it, waits for the confirmation, then opens with
  `ONBOARD_NONE` (the program registers the isolated child and syncs it).
  The wallet asks twice for a new trade.
- **Local:** the control API plays the API with a local onboarding key that
  holds the permission (`phoenix-localnet onboard-ixs`, built with the Rise
  builders, byte for byte equal to the live response apart from the
  exchange's own addresses); its send endpoint signs only exactly what it
  built, with the fee payer's signature present.
- **Trust:** the API is off-chain and can refuse or be down, which blocks
  opening new trades but never touches open ones or closes. It cannot get
  the wallet to sign anything but the checked instructions.
- **Not yet confirmed:** the final send step on mainnet (it spends a few
  cents of SOL); it is the first step of the smoke test (B-007).
- **Rejected:** requiring the Flight or delegated grant before launch (they
  stay supported, `--onboarding flight|delegated`, as optional
  improvements: onboarding inside the open, no API dependency); a shared
  Phoenix account owned by the user's wallet (breaks per-trade isolation and
  the permissionless crank).

## D-038 CI on GitHub Actions runs every suite, the real-Phoenix one included

`.github/workflows/ci.yml` runs on every push and pull request in five jobs:
hygiene (gitleaks over the whole history, no tracked key or env files,
rustfmt, prettier, eslint, tsc), rust (clippy `-D warnings`, curve math, the
local exchange tool, Phoenix layouts, codec vectors up to date), program
(stub-venue SBF build, every stub program test and the property tests; the
binary is handed to the next job), typescript (every package with
`RAMPHUB_REQUIRE_E2E=1`, so the validator and LiteSVM suites fail rather
than skip, and the web build) and phoenix (`scripts/test-integration.sh`
against the real binaries, fetched read-only from mainnet; the repository
secret `PHOENIX_MAINNET_RPC_URL` replaces the public RPC if it rate-limits).

- **Supply chain:** only GitHub's own actions, pinned by commit SHA; the
  token is read-only and checkouts drop it; Agave and gitleaks come from
  the same checksum-verified scripts as on a developer machine; Rust from
  rustup at the pinned version.
- **Toolchain pinned** to the one used locally (1.98.1) so a new stable
  release cannot turn CI red with new clippy lints; bumping it is a commit
  of its own.
- **No keys, no sends:** nothing in CI signs for or sends to a public
  cluster.
- **Not in CI:** the browser suite (it needs the whole stack fed by
  Phoenix's live market data, D-032); it stays a local check before a
  release.
- **Rejected:** third-party Rust or Solana setup actions (more code with
  access to the job for no gain); running the real-Phoenix suite only on
  demand (it is the one that proves the integration still matches the live
  binaries, which Phoenix can upgrade at any time).

## D-039 Deploying: verifiable build, then the program belongs to a Squads multisig

`scripts/deploy/deploy.sh` prepares the deploy and is never run by this
work. Without `--execute` it checks what it can read and prints each
command. With `--execute` it runs the steps in order and can be re-run
(finished steps are skipped). On mainnet it also needs
`RAMPHUB_MAINNET_DEPLOY=<program id>` and a clean, pushed commit.

1. **Build.** On mainnet the build is verifiable: `solana-verify build` in
   the official `solanafoundation/solana-verifiable-build:4.2.2` image, the
   same Agave as everything else (D-002). Two runs here gave identical
   binaries (executable hash `c6656d13…252f` at commit 231f381).
2. **Deploy** with the deployer as temporary upgrade authority.
3. **Check** that the on-chain code equals the local build.
4. **Lookup table** from `ramphub-admin create-lookup-table`, saved to
   the cluster config. Its authority stays with the deployer: an address
   lookup table's authority cannot be transferred. Losing it only means
   making a new table, never funds.
5. **Handover.** The upgrade authority goes to the multisig's vault.
6. **Config.** The multisig itself runs `init_config` and becomes the config
   admin. `ramphub-admin init-config --authority <vault>` (also
   `update-config` and `set-onboarder`) simulates the transaction with the
   vault signing and prints it for Squads' "Import base58 encoded tx": the
   serialized legacy message, without signatures, with the vault as fee payer
   and only signer. That is the format Chainlink's CCIP generator produces
   for the same import. The vault pays the config's rent (about 0.007 SOL);
   the script says when it needs funding.
7. **Done** once the upgrade authority and the config admin are both the
   vault. The deployer key then has no power over the program.

Why the multisig initialises the config: `set_admin` needs the old and new
admin to sign together. A Squads vault signs only inside its own vault
transaction, so handing the admin role from a deployer key to a vault
afterwards does not work. Only the upgrade authority can initialise the
config, so nobody can get in first between the handover and step 6.

**Rehearsed end to end (2026-10-06)** on a local validator with mainnet's
feature set (`--clone-feature-set`), the Squads v4 program and its config,
and Phoenix's global config and perp asset map, all cloned read-only from
mainnet. The program was deployed under a throwaway id
(`scripts/set-program-id.sh`, also fixed to work on macOS). The lookup table
was built from mainnet's real Phoenix keys (33 addresses), and the authority
was handed to a real 1-of-1 Squads multisig. The printed base58 was decoded
the way the import does, then proposed, approved and executed through
Squads; our program ran under Squads' CPI with the vault paying. A re-run
reported every step done. Afterwards the deployer's upgrade attempt and its
`update-config` were both refused, and `update-config --authority`
simulated cleanly. The script also refuses the Squads multisig account given
in place of its vault (a mistake that would lock the program).

**SBPF version, found during the rehearsal.** Our build is SBPF v0. Mainnet
accepts v0 deploys today, but SIMD-0500 ("Disable deployment of SBPF v0, v1
and v2 programs") is pending on mainnet, and SBPF v3 is active (epoch 993).
After SIMD-0500 activates, a v0 program can only be upgraded by a v3 build,
which must be tested first: compute (D-035) and every suite on the real
binaries. A test validator with default features already rejects v0
("sbpf_version ... not enabled"), so rehearsals must clone mainnet's feature
set.

- **Not verified here:** Squads' web import itself (its format is
  undocumented; the rehearsal decodes the same bytes with web3.js's
  `Message.from`, as such importers do), and publishing the verification
  (`solana-verify verify-from-repo`, `export-pda-tx` for the multisig),
  which needs the repository to be public.
- **Recommended:** a Squads time lock (for example 24 hours) so users can
  leave before an upgrade lands, and an audit before real funds
  (THREAT_MODEL.md).
- **Rejected:** keeping a single deployer key as upgrade authority or
  admin; initialising the config with the deployer and transferring it
  (`set_admin` cannot take a vault); making the program immutable at once
  (it removes the fix path before an audit, and it remains an option later).

## D-040 Container images for the crank and indexer

`deploy/Dockerfile` has two targets (`crank`, `indexer`) on the pinned
`node:22-bookworm-slim` image (by digest; Node 22.23.3, the version the
repository is tested with). `deploy/compose.yml` runs both. The runbook is
`deploy/OPERATIONS.md`.

- **Run TypeScript as is.** The images run `node --import tsx src/main.ts`,
  the same entry points as local runs. `tsx` moved from dev to runtime
  dependencies of both apps, so the images install production dependencies
  only (about 450 MB, half of it the Node image).
- **Keys never in images.** `.dockerignore` is an allow-list (manifests and
  runtime sources only). The crank's keypair is mounted read-only at run time
  (a compose secret). Containers run as `node`. No key files were found in
  the built images.
- **Indexer:** SQLite on a `/data` volume, the API bound to localhost by
  compose, and a health check on `/health`.
- **Verified** against the local Phoenix exchange: images build, the crank
  ticks in dry run (and rightly skips policies whose mark is stale), and the
  indexer reports healthy. That run showed that an RPC pruning its history
  can't backfill steps. The runbook therefore requires an archival RPC and
  a persistent volume.
- **Rejected:** bundling to one JavaScript file (CommonJS/ESM interop risk
  for no gain at this size); baking the RPC URL or the keypair into the
  image.

## D-041 A build for Phoenix's beta deployment, chosen at compile time

Phoenix runs a beta deployment on mainnet with test USDC. What the program
relies on was checked read-only on 2026-10-06:

- **The beta exists and is complete.** Program `phDEVv4…`, global config
  `3CkM38…`, gated like production (same status byte). Ember's state and
  vault for it convert test USDC `DPTST…` into the beta's canonical mint
  `pHUSD…`. Flight's global state for it exists, and both arena headers
  hold one arena.
- **Markets differ from production:** SOL (15x), BTC (20x), XAU, NVDA and
  others, but no ETH.
- **Hawkeye serves the beta.** Its views take the Phoenix program and global
  config as accounts; a simulated `view_bbo` on beta SOL returned data.
- **There is no beta API.** `ramphub-admin exchange-keys` rebuilds the
  API's exchange-keys view from the chain. For production its output is
  identical to the API's.

**Program:** `--features phoenix-beta` swaps the seven Phoenix-specific
constants: program, log authority, global config, Ember state and vault,
Flight global state and onboarding authority. Rise's CPI helpers invoke
whichever Phoenix program account they are given, and the program pins that
account to these constants, so nothing else changes. The binary holds only
the beta's Phoenix id (and the default build only production's). The feature
cannot be combined with `stub-venue` (compile error).

**Tests:** `PHOENIX_ENV=beta cargo test -p ramphub-perp --lib --features
phoenix-beta` checks every beta constant against Rise's own beta
derivations. A guard test fails if the build and `PHOENIX_ENV` disagree;
seven tests fail if a beta build is tested as production.

**Off-chain:** the SDK's `PHOENIX_DEPLOYMENTS` holds both sets of addresses.
`PHOENIX_ENV=beta` (`NEXT_PUBLIC_PHOENIX_ENV` in the web build, inlined by
Next.js) selects the beta when the SDK loads, as Rise does. The codec
vectors now carry both sets from Rise (`phoenixAddresses`), and the SDK is
tested against them. That test found the SDK's mainnet USDC mint was wrong
(`EPjFWdd5…ZsFxw9…`, not `EPjFWdd5…N1xzy…`). The web app on mainnet and
the smoke test would have built transactions the program rejects; no funds
were at risk. Fixed. `PHOENIX_ENV=beta scripts/deploy/deploy.sh …` builds
the beta program (verifiably too) and runs the admin steps against the
beta.

- **Not verified:** the real-Phoenix suites and the local exchange run the
  production program ids (the Rise fixture), so the beta build is covered
  by its unit tests, the binary check and the on-chain reads above.
- **Onboarding on the beta:** it is gated, and Phoenix's public onboarding
  API builds for production. A beta smoke test still needs Ellipsis Labs to
  onboard (or a beta API); see BLOCKERS.md B-007.
- **Rejected:** a Phoenix program id in the runtime config, which would let
  an admin point the program at a fake "Phoenix" holding users' collateral
  (D-015 forbids any admin path to funds); a fork of the program for the
  beta.

## D-042 Security headers on the web app

`apps/web/next.config.ts` sends a Content-Security-Policy and related
headers on every route, following Next.js 16's "without nonces" guide.

- **No framing:** `frame-ancestors 'none'` and `X-Frame-Options: DENY`,
  because the app asks wallets to sign.
- **`connect-src` is built at build time** from the same variables as
  `lib/config.ts`: the RPC, the indexer, Phoenix's API (HTTPS and WebSocket)
  and, on localnet, the control API. An empty variable counts as unset in
  both places, so the policy and the app always agree.
- **Scripts** come only from the app itself. `'unsafe-inline'` is needed by
  Next.js without nonces, and `'unsafe-eval'` only in development.
- **Images** may come from any HTTPS host (market logos come from Phoenix's
  metadata).
- **Also sent:** `nosniff`, a strict referrer policy, a permissions policy
  denying camera, microphone, geolocation and payment, HSTS in production,
  and no `X-Powered-By`.
- **Verified:** `e2e/security.spec.ts` checks the headers on every page and
  fails on any CSP violation. Removing Phoenix's API from the policy makes it
  fail with each blocked request. The whole browser suite passes with the
  policy (52 runs). The CSP and open-trade specs also pass against a
  production build (no `'unsafe-eval'`), and a production build configured
  for mainnet allow-lists only mainnet's RPC and Phoenix.
- **Rejected:** nonces through a proxy. They would make every page dynamic
  for a modest gain over `'self'` with no third-party scripts. They are
  worth revisiting if third-party scripts are ever added.

## D-043 The child trader's subaccount is chosen at random when opening

Phoenix lets anyone register a trader, or create its conditional-orders
account, for any authority. The authority's identity doesn't need to sign
(REVIEW.md H-2). The child used to sit at fixed subaccount 1. Its address
was known as soon as the parent was onboarded, in a separate transaction
under the API path (D-037).

On a gated exchange, a squatted child is not enabled, and `create_policy`
failed for good; a bot could block every new trade. On an ungated exchange,
the trade opened on the squatter's account, with collateral sweeps on, so it
was not isolated. Both were reproduced on Phoenix's binaries.

**Decision:**

- `create_policy` takes `child_subaccount` (1 to 100). Clients choose it at
  random among indexes with no trader account yet (`chooseChildSubaccount`),
  so the child's address is unknown until the transaction lands. Every later
  instruction reads the child from the policy.
- An existing child is accepted only if it is isolated exactly as the
  program registers it: this authority, this subaccount, one position,
  sweeps disabled. It is synced from the parent if not yet enabled.
  Otherwise the program fails with `ChildTraderUnusable` (6032), and the
  client opens with another index.
- An existing conditional-orders account must belong to the child and hold
  at least 8 orders.

**Why 100:** Rise's `register_trader` encoder refuses indexes above 100
(`InvalidSubaccountIndex`). Phoenix itself accepted up to 255 on the fixture,
but the program follows the SDK's limit.

**Residual:** someone watching parent onboardings could squat all 100
indexes for one trade, with sweeps on, before it opens. That costs about
0.28 SOL of rent (0.0028 SOL each) and must land within seconds. The victim
opens under a new policy id for a fraction of a cent. A block producer could
also reorder the opening transaction. Phoenix has no way to change a
trader's preferences later, so a squatted account cannot be repaired, only
refused.

**Rejected:**

- **Accepting any existing child.** That loses isolation.
- **Onboarding inside the opening transaction.** Phoenix's API sends its own
  transaction, so ours can't join it.
- **Deriving the index from on-chain data.** A predictable index is
  squattable.

## D-044 Only orders that add risk require Flight

`rebalance` and `update_curve` used to require Flight for every order once
the config enabled it, with no fallback. A builder that isn't registered, or
a Flight outage, therefore stopped every step down for every policy. The
threat model claims the admin cannot pause rebalances (REVIEW.md M-1,
reproduced on Phoenix's binaries).

**Decision:**

- When Flight is enabled, a non-reduce-only order without Flight fails with
  `FlightRequired`. Reduce-only orders (step downs, pullback caps, band
  reductions, past-stop closes) go straight to Phoenix when the tail leaves
  Flight out.
- The opening order still requires Flight (outside the deposit cooldown,
  D-020), so the builder earns its fee on every order that adds exposure.
- The crank retries without Flight when the Flight-routed transaction fails
  to simulate, and logs `flight_bypassed`.
- The minimum staleness limit is raised from 1 to 25 slots, Phoenix's own
  oracle window.

**Cost:** a crank may leave Flight out of reductions, so the builder can
lose its fee (at most 0.1%) on those orders. Protection comes first.

**Rejected:**

- **Making Flight optional for every order.** It would lose the fee on
  increases for no safety gain.
- **Keeping Flight required with a program-side fallback when the Flight CPI
  fails.** A failed CPI aborts the whole transaction on Solana, so the
  fallback has to happen in the caller.

## D-045 Up levels get the recovery buffer too

The brief defines the recovery buffer for down checkpoints only. Without one
on up levels, a price resting on an up level changed the multiplier on every
crossing: 20 times in 20 one-tick steps (REVIEW.md M-2). Each change was a
resize paying fees, spread and a tip.

**Rule, mirroring the down latch:**

- An up level applies at its price `Q` the first time it is reached.
- Once it has applied, falling back below it steps down immediately, which
  reduces risk.
- It returns only at `Q × (1 + buffer)` (`Q × (1 − buffer)` for a short).

The effective multiplier is never above the plain zone lookup, so an up
level configured lower than the zone below it still applies at once. The
buffer only ever delays a higher multiplier.

**State:** `up_level` (levels currently applied) and `up_max` (highest level
applied since entry or the last curve edit), stored in two of the policy's
padding bytes (the size is unchanged). A curve edit resets both, since they
refer to the old checkpoints.

**Considered:**

- A first version kept a single "lowest lost level" marker. It also held
  back a higher level that had never been reached, until the lower one
  returned. A differential case (random-32) showed it; the `up_max` form
  doesn't.
- A stateless rule using the peak can't tell holding above a level from
  returning to it.

**Effect:** the brief's fixtures A to G are unchanged (their buffer is 0).
11 of the 250 random simulations changed, none with more resizes. The new
shared vector "Up level buffer" pins the behaviour in Rust and TypeScript.

## D-046 Closing works on a market Phoenix has closed

Every instruction, `close_policy` included, required the market to be an
active perp in Phoenix's perp asset map. After Phoenix closes and tombstones a
market, the policy's collateral could not leave without a program upgrade
(REVIEW.md M-3, reproduced on Phoenix's binaries).

**Decision:**

- In funding mode (closing), a market that isn't an active perp is accepted.
  The orderbook account is then checked only by key, against the policy's
  market, since Phoenix may delete it.
- Every venue method that reads the market (snapshot, position, orders, the
  floor) refuses on an inactive market. Trading and creating can't run on
  one, and nothing reads another market's entry by mistake.
- `close_policy` on a closed market skips the order and the floor cancel. It
  withdraws everything to the owner if the child holds no position in any
  asset, and fails with `PositionStillOpen` otherwise. Phoenix settles
  positions before tombstoning a market, so the owner may need to wait for
  that. As on an active market, the first close marks the policy Closed and
  a re-run collects anything Phoenix's cooldown held back.

**Rejected:** letting trading instructions run on an inactive market (they
need its price and book); an admin escape hatch (D-015: no admin path to
funds).

## D-047 The native stop executes no further than liquidation

The stop's execution bound was 50% past its trigger (D-028), so that a gap
fills it. Someone who could front-run Phoenix's executor could clear the
bids between the stop and that bound and fill the whole position near it
(REVIEW.md M-4).

**Decision:**

- The stop's execution price is the tighter of the 50% gap bound and
  `stop_execution_bound` (curve-math): the liquidation price of a position
  sized at the stop at the lowest leverage it can have there.
- That leverage is the lowest of every multiplier in the curve (start, down,
  up, pullback, market maximum; with no crank, the last sizing can be any
  zone's), reduced by the band and 1% for drift and lot rounding.
- A real position at the stop was sized at or beyond it, at that leverage or
  higher, so its liquidation is at or beyond the bound. Past the bound a
  fill returns nothing to the owner, so refusing it costs nothing.

**Verified:**

- A property test over random curves and markets shows the bound never
  cuts above the true liquidation of such a position. It fails if the
  band slack is removed.
- On Phoenix's binaries, the long test curve's stop at 139.50 executes
  down to 114.17 (18.2%) instead of 69.75, and the existing gap tests still
  fill.

**Effect:** the tightening is largest when the lowest leverage is high. At
a lowest leverage of about 2x or less the gap bound already binds and
nothing changes.

**Rejected:** a fixed tighter percentage. It would leave positions open on
genuine gaps that could still have returned money.

## D-048 Record-only rebalance when Phoenix refuses the resize

A failed CPI aborts the whole transaction. If Phoenix refuses a resize
(initial margin, a market in reduce-only mode, no liquidity within the
slippage bound, or no Flight for an increase, D-044), the new peak and
arming computed in the same call are lost, and pullback protection then
measures from a stale peak (REVIEW.md L-4).

**Decision:**

- `rebalance` takes a `record_only` flag (a trailing byte in its params).
  With it, the program evaluates the curve at the mark and saves the peak,
  arming, latch, pullback and up-level state without trading.
- It keeps the multiplier on record, the one the position is sized for.
  The next normal rebalance therefore still sees the change and makes the
  resize, so record-only cannot be used to skip a step.
- No tip. A call that records nothing fails with `NothingToDo`, as a no-op
  rebalance does. It never sets the one-resize-per-slot marker, so a resize
  or close in the same slot still goes through.
- Like a normal rebalance, if the venue shows the position already closed
  by the native floor or take-profit, it records that and hands over to the
  owner.
- The crank tries it after a resize fails in simulation for any reason
  other than a race, on policies whose state updates it records
  (`--state-updates`). It goes straight to Phoenix: nothing trades, so
  Flight is not needed.

**Rejected:**

- Treating a zero fill as a state-only update inside the normal call. It
  covers only the empty-book case, not Phoenix's own refusals, and it
  blurs the rule that a resize either fills or fails.
- Pre-checking Phoenix's initial margin in the program. That would mean
  re-implementing Phoenix's margin rules, which we do not do.

## D-049 A policy's slippage is capped at 3%

Every order a permissionless caller can trigger (resizes, the close past a
trigger) and the take-profit leg are bounded by the policy's stored
slippage. The caller builds the transaction, so it can move the book
around its own `rebalance` and fill the policy at that bound (REVIEW.md
L-6). The bound could be set up to 10%.

**Decision:**

- A policy's slippage (create and update) is capped at 3%
  (`MAX_POLICY_SLIPPAGE_BPS`). The app uses 1% and every client and test
  stays within 2%.
- The owner's own close keeps a per-call bound of up to 10%
  (`MAX_SLIPPAGE_BPS`): the owner signs it and may need it to get out of a
  thin book in one call.
- The SDK's copies of both limits are checked against the program through
  the shared codec vectors.

**Effect:** what a caller can take from a resize drops from 10% to at most
3% of it. A step down on a book thinner than 3% fills partly or not at all;
the native floor still protects the position, and the next rebalance
continues.

**Rejected:**

- A minimum band. The brief's fixture scenarios run on the program with
  band 0, and with tips paid by fill share (REVIEW.md L-2), a band-0 resize
  is one the owner asked for.
- Referencing the order's limit to the oracle instead of the mark. The
  mark already blends the oracles with a clamped book mid (D-028), so the
  caller cannot move the reference much; the bound is the exposure.

## D-050 The position stays within Phoenix's first leverage tier

Validation and sizing use the market's maximum leverage and count
unrealised profit in full (REVIEW.md L-7). Mainnet, read from Phoenix's
public API on 2026-10-07:

- The unrealised-profit factor for margin and liquidation is 100% on every
  market. Only withdrawals use a lower factor (70% on SOL, BTC and ETH, 1%
  or 0% elsewhere), and the program withdraws only after the position is
  flat. Nothing to model.
- Every tier after the first has 1x leverage. The first tier's limit equals
  the open-interest cap: about 321,600 SOL ($38M), 735 BTC ($62M) and
  24,100 ETH ($62M).

**Decision:** opening and every resize cap the position at the first
tier's limit (`tier0_upper_bound_lots`, already read from the perp asset
map and tested byte for byte against Rise). A capped position runs below
its target leverage, which is the safe direction. While the cap holds, a
rebalance finds nothing to do and fails with `NothingToDo`, so no tip can
be farmed from it.

**Verified:** with the fixture market's limit lowered to just above the
opening size, a step up stops at the limit and Phoenix accepts it. Without
the cap Phoenix accepted a position past the limit, so the cap has to be
in the program.

**Rejected:** validating curves against higher tiers. Today they are 1x,
so a curve would have to stay under the first limit anyway.

## D-051 Leverage changes only at the owner's marks

The owner decided on 2026-10-07: keep the leverage the user set, and change
it only at the price marks the user set; a trade with no marks should
behave as a normal trade. This replaces the brief's rebalancing band, which
also resized whenever leverage drifted outside a band around its target.

**Decision:**

- `rebalance` and `update_curve` resize only when the effective multiplier
  changed: a checkpoint, the recovery buffer or the pullback rule (the
  owner's marks). Between marks the position size stays as it is and its
  leverage moves with the price. A curve without checkpoints is opened once
  and never resized; its stop and take-profit rest on Phoenix.
- The band must be 0 (`BandNotSupported`, 6033). The field stays in the
  layouts, so nothing else moves; the app no longer shows it.
- curve-math gains `ResizeRule::Marks` beside the brief's `Band` rule. The
  program, the SDK preview, the crank, the web previews, the replay and the
  landing demo use `Marks`. The brief's fixtures and band test keep `Band`
  and pass unchanged; the same paths under `Marks` are new shared vectors,
  with expected values worked out by hand with an independent model.
- **Resize cap.** Without band trims, a resize far from where its zone was
  checked could be liquidated before the next mark: after a late crank, a
  curve edit or a pullback release at a new peak, in a zone without a far
  edge. `safe_multiplier_at` sizes such a resize at the highest leverage
  whose liquidation still sits past the zone's next boundary by the safety
  margin. The multiplier on record stays the user's. A property test shows
  it never binds where a validated zone was checked, so normal operation
  is untouched.
- **Normal trades.** A curve with no checkpoints never changes its
  multiplier, so its zone is checked at the entry price rather than at the
  take-profit. A plain 10x long with a 5% stop and a 10% take-profit
  passes; an edit that raises its leverage after a rally is capped where it
  lands.

**Effect on the fixture paths** (no fees): A ends at the stop with $47.15
instead of $49.62 after 3 resizes instead of 10; B at the take-profit with
$274.74 instead of $310.62; C $86.99 instead of $91.82; D $79.57 instead of
$85.73; E $134.76 instead of $146.21. Resizing at every move trims the
position as it falls and adds as it rises, so it ends higher on each path,
at the cost of many more trades, fees and tips.

**Brief deviations, at the owner's request:** the rebalancing band and the
band-rebalance integration test are replaced by "nothing is resized
between marks" tests on both venues. The brief's fixture numbers stay in
curve-math as the reference model.

**Rejected:**

- A band kept only for trimming risk. It would change leverage between
  marks, which the owner ruled out; the zone check plus the resize cap keep
  positions safe without it.
- Removing the band field from the accounts and parameters. It would move
  every layout for no gain; requiring 0 is explicit and tested.

## D-052 Limit entries wait in the policy and open by the crank

Traders expect to open at a price, not only at the market. A resting limit
order on Phoenix would leave a position appearing later with no floor and
the program unaware, so the policy itself waits.

**Decision:**

- `create_policy` takes `limit_price`. With one, the curve is validated
  anchored at the limit (the policy's entry price), the collateral is
  deposited and the policy is `Pending` with no position. A limit the mark
  has already passed is refused (`InvalidLimitPrice`).
- Once the mark reaches the limit, a permissionless `rebalance` opens it:
  the curve evaluated at the mark (a gap through a mark opens at that mark's
  leverage), the resize cap (D-051), an order no worse than the limit and
  within the policy's slippage, the floor placed in the same instruction,
  the step fee paid. With nobody trading at the limit yet the order fills
  nothing and the call fails, so a limit only fills at its price or better,
  like a resting order; the crank treats that as waiting.
- Before the limit, or once the price has gapped past the stop as well,
  there is nothing to do. `update_curve` and `partial_close` refuse a
  pending policy; `close_policy` cancels it and returns all the money.

**Rejected:** a resting Phoenix limit order (no floor at the fill, and the
program would not see it fill); a Phoenix conditional order that opens
(executed by Phoenix, not by the program, so no floor either).

## D-053 Partial close keeps the leverage

Taking part of a trade out should not change how it is managed.

**Decision:** `partial_close` (owner) sells `share_bps` of the position,
reduce-only and all or nothing, resizes the floor to what is left, and
withdraws the same share of the money to the owner's account. The leverage
and the curve therefore stay as they were. On Phoenix the money leaves the
isolated child with `transfer_collateral` (the Rise CPI wrapper), capped at
what Phoenix lets leave the child; withdrawing less only lowers the
leverage. Within Phoenix's deposit cooldown the call fails before anything
moves (`WithdrawalPending`). `collateral_deposited` is scaled by the share so
profit and loss stay measured against what is still in the trade, and the
`PartialClose` receipt records what reached the wallet.

**Verified on Phoenix's binaries:** half a position taken out with its floor
kept, the rest closing normally; refused within the cooldown with nothing
sold.

**Rejected:** selling without withdrawing (the curve would then target a
smaller trade at a lower leverage than set) and withdrawing without
selling (leverage would rise above the curve's).

## D-054 Following Phoenix's 2026 upgrade (Rise 0.9.0)

Phoenix upgraded its mainnet programs (found 2026-11-02) and released Rise
0.9.0. On the new binaries `SyncParentToChild` copies the parent's
preference bits onto the isolated child, so the `disable_collateral_sweep`
flag the program asks for at registration no longer survives: the two H-2
audit tests that check it failed, and the code from before any of this
session's changes failed the same way.

**Decision:** pin Rise 0.9.0, and in `open_trader`, once the child is
ready, set the child's `disable_collateral_sweep` with Phoenix's
`update_trader_preference_bits` whenever it is not set, then check it again
and refuse the trade (`ChildTraderUnusable`) if it still is not. The
authority PDA signs as trader and as its own permission. Rise 0.9.0 has
only an off-chain builder for that instruction, so `phoenix_preferences.rs`
encodes it in place and is tested byte for byte, data and accounts, against
`create_update_trader_preference_bits_ix`. Every other in-place layout and
encoding was re-checked against 0.9.0 unchanged.

To notice the next upgrade before it bites, `scripts/phoenix-programs.mjs`
fingerprints the deployed code of Eternal, Ember, Hawkeye, Flight and
Flicker (SHA-256 of the program data, read-only) against
`config/phoenix-programs.json`, and exits 1 on a change;
`.github/workflows/phoenix-watch.yml` runs it daily (once B-008 lets
Actions run). The recorded fingerprints match the binaries the suites
passed on.

**Verified on Phoenix's new binaries:** all real-Phoenix suites (probe 5,
integration 18, markets 9, flight 5, audit 13 including a new test that a
market and a limit open keep the child's sweeps disabled, limit and partial
close 4), all stub suites, the codec vectors (unchanged), and the browser
suite on the rebuilt local exchange. Phoenix's live onboarding API answer
still passes the SDK's checks.

**Rejected:** relying on the registration flag (Phoenix now overwrites it);
setting the flag on the parent (the owner's own trader, which the program
does not control).

## D-055 Google sign-in through Privy

Many traders don't have a browser wallet. Signing in with Google should be
enough to trade.

**Decision:** "Continue with Google" through Privy's headless OAuth, which
creates a Solana embedded wallet on first sign-in. Privy splits the key
so that neither Privy nor this app can sign alone, and the app never sees it,
which keeps the brief's rule never to request or store a user's private key.
That wallet is the trade's owner like any other: the program does not
change, and closes and withdrawals still go only to it.

- Browser wallets keep connecting through the app's own Wallet Standard
  menu (the e2e test wallet included), under the Google option. A connected
  browser wallet takes priority over a Google session. Privy's external
  wallets are left on but unused: with `disableAllExternalWallets` Privy's
  wallet list never becomes ready, so it never creates the Google user's
  Solana wallet (found 2026-11-09, reproduced and fixed). Only Privy's own
  wallet is ever used for a Google session.
- Browser tests can't use Google, so on the local cluster the app lets them
  sign in through Privy's wallet sign-in with a throwaway Ethereum key
  (`__ramphubTestLogin`); after sign-in the path is the Google user's:
  Privy creates the Solana wallet, which signs a real trade in
  `e2e/login.spec.ts`. Never exposed on mainnet.
- The wallet only signs. `lib/privy-signer.ts` turns Privy's
  `signTransaction` into the two kit signers the app already used: one that
  sends through the app's RPC after the app's own simulation (`send.ts`), and
  one that only signs (Phoenix's onboarding API). Both refuse a signed
  transaction whose message differs from the one simulated and shown.
- Privy's signing window previews a transaction on a public cluster, so it
  is shown on mainnet and off on the local cluster.
- A new Google wallet is empty: the account menu has "Add funds" (the
  address, what to send: USDC on Solana and a little SOL). Card purchases
  through Privy stay off because fiat on-ramps are out of scope for v1.
  "Export wallet key" opens Privy's own window, for moving to another wallet.
- Off unless `NEXT_PUBLIC_PRIVY_APP_ID` is set; the content security policy
  adds Privy's hosts only then (`next.config.ts`).
- Signing in is never silent (found 2026-11-08: a Google sign-in left the
  header showing "Log in"). While the user is signed in but the wallet isn't
  usable, the header shows "Finishing sign-in..." with their email; a wallet
  that can't be created shows Privy's reason with "Try again" and "Log out".
  A failure finishing the sign-in after Google is reported from the hook's
  state, because Privy does not call the error callback for it.

**Rejected:** Privy's login window for everything, browser wallets included
(a second wallet list beside the app's, and the e2e wallet would depend on
Privy's servers); sending through Privy's `signAndSendTransaction` (Privy
knows only public clusters, and it would skip the app's simulation and
plain-language failures); Web3Auth and similar (same trust model, and the
owner already has a Privy app).

## D-056 Describing a curve in plain words

Presets are quick but fixed, and the curve editor asks the trader to place
each level by hand. Many traders know what they want in a sentence.

**Decision:** a "Describe it" box in the ticket's Protection section. The
trader types how leverage should move; a small built-in reader
(`apps/web/lib/intent.ts`) turns it into an ordinary custom curve, which is
read back in plain words, previewed on the charts and checked by the same
validation as any curve, with the same one-click fixes. The editor stays for
placing levels by hand.

- It reads clauses of a condition and an action. Conditions: a move in %
  ("if it falls 5%", "-3%"), a dollar price ("below $95"), "every N%", a
  pullback from the top. Actions: a leverage ("2x"), a change ("add 1x",
  "1x less", "halve", "double", "cut by 30%"), "back to my starting
  leverage", "close". It also sets the stop, take-profit and starting
  leverage ("stop at 8% down", "take profit at $120", "start at 10x").
  "Against me" and "my way" follow the trade's side; "falls" and "rises"
  are the price's own direction.
- A relative step builds on the step before it on that side. Repeats run
  to the stop, the take-profit, a cap ("max 10x") or the market maximum.
- It never guesses silently: what it can't read is shown back word for
  word as left out; a level past the stop or take-profit, a leverage over
  the maximum, or pullback protection with no boost to arm it is
  explained. A clause with a price or % it couldn't place is never taken as
  the starting leverage.
- Building a curve pins the stop it was built around, so the read-back
  stays true while the price moves.

**Rejected:** a language model (the owner chose the built-in reader: free,
instant, nothing leaves the browser, testable; it can be added later behind
the same function); a form of drop-downs (the editor already covers
structured input).

## D-057 Deposits from other chains through Aurora Intents

Traders hold money on many chains; trading here needs USDC on Solana.

**Decision:** "Add funds" gets a "From another chain" tab built on Aurora
Intents (on NEAR Intents). The user picks a source chain and token (USDC,
USDT and the main coins on Ethereum, Base, Arbitrum, Optimism, Polygon, BNB
Chain, Avalanche, Tron, and BTC on Bitcoin), an amount and a refund address
on that chain; the app asks Aurora for a quote to USDC on Solana
(`nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near`, mint
`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) with the user's own Solana
wallet as the recipient, shows the deposit address with its network, token,
exact amount and minimum received, and polls Aurora's transactions endpoint
until it reports an end. `apps/web/lib/aurora.ts`,
`components/cross-chain-deposit.tsx`.

- The program and the trade flow are unchanged: Aurora settles USDC in the
  user's wallet, and the trade opens from there as usual. The app never
  holds the funds; Aurora's deposit addresses do, until delivery or refund.
- Called from the browser: Aurora allows it (CORS reflects the origin) and
  says its key is public by design. `NEXT_PUBLIC_AURORA_APP_KEY` turns it on;
  the content security policy adds `intents-api.aurora.dev` only then. The
  key lives in the git-ignored `.env.local`, not in the repo.
- Estimates while typing are "dry" quotes (no address made); until the
  user's refund address is valid they use well-formed stand-ins, because
  Aurora rejects a malformed one. The deposit address always uses theirs.
- Checked against Aurora's live API (2026-11-09): 10 USDC from Base quoted
  9.987 USDC on Solana in about 32 s; a real quote returned a Base deposit
  address valid for three days. Aurora's fee on stablecoins is 2 bps; an
  integrator fee can be set per key in Aurora's client portal (none set).
- Aurora delivers on mainnet Solana: on the local cluster it cannot reach
  the local test USDC, which the tab says. The browser test stands in for
  Aurora by default; `AURORA_LIVE=1` runs it against the real API.

**Rejected:** Aurora's embedded widget (another visual language beside the
app's, and a frame to allow); a server proxy (not needed for a public key
and an API that allows browsers); persistent per-user deposit addresses
(their creation endpoint is not documented; a later step).

## D-058 The public demo on devnet runs the simulated venue

Phoenix is not on devnet (D-036), so a devnet deployment cannot trade on
Phoenix. For a public, clickable demo the program is built with
`--features devnet-demo`: the simulated venue (`stub-venue`, the same code
the stub tests and `LOCALNET_VENUE=stub` use) under its own program id,
`DEVNET_DEMO_ID` = `4P8KChwCuzxBiS39RGLYQNtZd3eAGZ4d3Bhp46EqdsrV`. The
production `declare_id!` line, the deploy script and `set-program-id.sh`
are untouched, and a build with the feature cannot be the production
program (another id).

- Setup: `deploy/devnet/setup.sh` builds, deploys and bootstraps (program
  config, test USDC, the SOL/BTC/ETH stub markets at Phoenix's live prices)
  and writes `config/devnet-demo.json` (addresses only). Throwaway keys in
  the git-ignored `keys/devnet/`. Rehearsed end to end on a local validator
  with devnet's feature set (`--clone-feature-set --url devnet`): the desktop
  browser suite passes against the devnet build, apart from the social
  sign-in test, whose test-only hook exists only on localnet builds.
- Two keys, not one: the deployer (upgrade authority, config admin) stays
  on the owner's machine; the operator (stub market admin, test USDC mint
  authority, faucet) runs in the hosted control service. Whoever holds the
  operator key can move the demo's prices and mint its test USDC, nothing
  else; it cannot upgrade the program.
- `ramphub-localnet serve --public` runs the control API without a
  validator, behind limits (`apps/localnet/src/public.ts`): the faucet gives
  at most 0.05 SOL and 1,000 test USDC, once per wallet per 10 minutes and 5
  times per caller per hour; a price set by hand must be within 1.5x of
  Phoenix's live price, 20 moves per caller per minute; a market held by hand
  returns to the live price after 10 minutes, so the shared demo never stays
  stuck. Onboarding routes are refused.
- Devnet SOL is scarce, so the feed publishes every market's price in one
  transaction every 5 s and scans for crossed floors with one request
  (about 0.09 SOL a day), down from one transaction and one scan per market.
- The web app gains `NEXT_PUBLIC_CLUSTER=devnet`: it reads its markets,
  prices and faucet from the control API like localnet, with devnet's RPC,
  `solana:devnet` wallets and explorer links. Deposits from other chains stay
  off there (Aurora settles on mainnet).
- Hosting: a new, separate Railway project (`deploy/devnet/README.md`) with
  three services, `control`, `crank` and `web`, each with its own Dockerfile
  in `deploy/devnet/` (Railway cannot pick a stage of a multi-stage
  Dockerfile). The indexer is left out; the app reads the chain directly
  without it.

**Rejected:** deploying the Phoenix build to devnet (every trade would fail:
Phoenix, Ember, Hawkeye and Flight are not there); the beta on mainnet
(needs Ellipsis Labs' test USDC and onboarding, B-007); one key for
everything (the hosted service would hold the upgrade authority); GitHub
Pages (static only; the crank and the feed must run all the time).

## D-059 Permissionless orders are bounded by equity, not only by price

**Context:** anyone can call `rebalance` and choose the moment, so anyone
can try to sandwich the resize it triggers (REVIEW.md L-6). The policy's
slippage bound is a share of price, but the owner loses that share of the
_traded notional_: at 10x, 1% of price on a full-size order is 10% of
equity, and the 3% cap (D-049) allowed 30%.

**Decision:** an order a permissionless caller triggers (a resize in
`rebalance`, or opening a limit entry) uses the policy's slippage bound
tightened so that filling the whole order at its worst price costs at most
5% of the policy's equity (`PERMISSIONLESS_SLIPPAGE_EQUITY_BPS`), and never
less than 10 bps (`MIN_PERMISSIONLESS_SLIPPAGE_BPS`) so a large resize can
still fill. With the app's 1% bound, a 5x step keeps 1%; a 10x order gets
0.5%. The owner's own `update_curve` keeps the policy's bound, and a close
past the stop or take-profit keeps it too: getting out matters more there,
and the native stop already allows far more (D-028).

**Consequence:** in a thin or fast book a large permissionless resize may
not fill (`OrderNotFilled`); the crank retries, and the native floor holds
meanwhile. Unit tests: `math::tests::permissionless_slippage_scales_with_the_traded_size`.

**Rejected:** lowering the per-policy cap for everyone (it would also
tighten the owner's own closes); scaling by the policy's multiplier rather
than the order's size (a small step at high leverage would be priced out
for no reason).

## D-060 The program enforces a minimum safety margin

**Context:** curve-math checks each zone so that its liquidation price lies
the safety margin beyond the next adverse boundary, but it prices the
position at the marks: trading fees, funding and the slippage of each
resize all eat into equity and are not modelled. curve-math accepts any
margin from 0 up to its maximum, so a policy with a margin of 0 could pass
validation and still be liquidated by costs alone.

**Decision:** `create_policy` and `update_curve` reject a curve whose
`safety_margin_bps` is below 100 (1%, `MIN_SAFETY_MARGIN_BPS`) with
`SafetyMarginTooLow` (6035). The check lives in the program rather than in
curve-math so the shared curve fixtures and their TypeScript mirror are
unchanged; the app's default stays 2%.

**Consequence:** existing policies are untouched until their owner edits
the curve. Stub tests: `unsafe_and_malformed_curves_are_rejected`,
`a_curve_edit_keeps_the_minimum_safety_margin`.

**Rejected:** modelling fees and funding inside curve-math (it would change
every shared fixture and still need assumed rates); tying the minimum to
the policy's slippage bound (the floor order's slippage is set separately,
D-028, so the link would be loose).

## D-061 The staleness limit is at most about a minute

**Context:** every step is taken on the mark price, and the admin could set
the oldest acceptable mark to 1,500 slots (about 10 minutes). In a fast
market a 10-minute-old mark can be far from the book, so a rebalance would
size the position for a price that no longer exists; the policy's slippage
bound then decides whether it fills at all.

**Decision:** `MAX_MAX_PRICE_AGE_SLOTS` is 150 (about a minute). That still
covers the devnet demo, which runs at 150 because its price feed publishes
less often, and mainnet stays at 25 (Phoenix's own window, the minimum).

**Consequence:** a deployed config set above 150 keeps its value until its
next update, which must set 150 or less. Stub test:
`the_price_age_limit_stays_within_its_bounds`.

**Rejected:** removing the admin's ability to relax the limit (a slow feed
on a test cluster would then stop every rebalance).

## D-062 Policy ids are random

**Context:** the child trader's address depends on the trade's authority,
which depends on the owner and the policy id. The app used the current time
in milliseconds as the id, so anyone watching a wallet could compute the
authority of its next trades and register all 100 possible children for
each likely id, which makes `create_policy` fail with
`ChildTraderUnusable` (D-043 picks a random index, but only out of 100).

**Decision:** the SDK's `newPolicyId` draws a 64-bit id from the platform's
secure random source (never 0), and the app uses it by default. Nothing
orders or displays policies by id, and the app keeps it as a `bigint`.

**Consequence:** the authority is unknown until the transaction is seen, so
a squatter would have to land 100 registrations ahead of it in the same
window. SDK test: `newPolicyId`.

**Rejected:** deriving the id from a hash of the owner and a counter (still
predictable to anyone who can read the counter).

## D-063 The demo identifies a caller by the address its proxy saw

**Context:** the public demo's limits per caller (D-058) keyed on the first
`x-forwarded-for` entry. A caller can send that header themselves and the
proxy appends to it, so every request could claim a new address and skip
the per-caller faucet and price limits (the per-wallet cooldown still held).

**Decision:** with `--public`, the caller is the last entry, the one the
demo's single proxy appended; without it the header is ignored and the
socket address is used.

**Consequence:** this assumes exactly one proxy in front of the server, as
on the current host. Another proxy hop in front would make every caller
look like that proxy and share one limit, which fails closed. Test:
`callerIp` in `apps/localnet/test/server.test.ts`.

## D-064 Permissionless steps need the mark confirmed by outside prices

**Context:** every step acts on Phoenix's mark. The audit worried that
pushing Phoenix's order book could move the mark and trigger a step. Phoenix's
mark price (`MarkPrice` in Rise 0.9.0) blends three sources with equal
weight: the median spot price of up to five outside exchanges, their perp
price, and Phoenix's own book mid, clamped within a radius of the outside
prices. On mainnet at slot 477694654 the radius was about 1.6% for SOL, 1.0%
for BTC and 1.7% for ETH, and every major mark sat within 0.05% of its
outside spot median. So the book alone moves the mark by a bounded amount
today, but nothing in the program held Phoenix to that.

**Decision:** the program reads the five outside spot prices next to the
mark. A permissionless step (a resize in `rebalance`, a `record_only` call,
or opening a limit entry) fails with `PriceUnconfirmed` (6036) unless the
mark is within 1% (`MAX_MARK_DIVERGENCE_BPS`) of the median of the outside
prices no older than the config's staleness limit, and fails the same way
when none is that fresh: a mark built from the book alone is the easiest to
push. The owner's own edits and closes, and a close past the stop or the
take-profit, do not wait: Phoenix's native orders act on the same mark, and
getting out comes first. The simulated venue reports its mark as its only
outside price.

**Consequence:** in a fast market where Phoenix's mark lags the outside
price by more than 1%, resizes wait until they agree; the native floor
holds meanwhile. Tests: `reference_price_is_the_median_of_fresh_sources`,
`divergence_is_measured_against_the_reference`,
`latest_mainnet_prices_agree_with_their_spot_sources` (mainnet snapshot),
and on Phoenix's binaries `rebalance_waits_while_the_mark_strays_from_outside_prices`
and `closing_past_the_stop_does_not_wait_for_outside_prices`.

**Also:** the layout tests now check every hand-written offset, including the
spot prices, against the Rise views on a second mainnet snapshot taken after
Phoenix's late-2026 upgrade (117 markets; slot 477694654) as well as the
original one.

**Rejected:** reading the perp component too (it tracks the same outside
exchanges, and a spot reference is the harder one to move); a tighter bound
(normal gaps are well under 0.1%, but a lagging mark in a fast market would
stall every resize).

## D-065 The devnet demo gives visitors test USDC, not SOL

**Context:** the public faucet (D-058) sent each visitor 0.05 SOL from the
operator, the same wallet that pays for the price feed. Visitors drained it
far faster than the feed (0.05 SOL each against about 0.09 SOL a day), and
an empty operator stops the demo's prices for everyone. Solana's own faucet
gives devnet SOL to anyone.

**Decision:** the public faucet mints 1,000 test USDC only (`maxSol` 0 in
`apps/localnet/src/public.ts`). The test controls and the Add funds dialog
link to https://faucet.solana.com for SOL on the devnet build. The hosted
`serve` command reads a missing SOL amount as none, not the local default of
10 SOL, so no request shape can make the operator send SOL. The local
cluster's faucet is unchanged (10 SOL and 1,000 test USDC).

**Consequence:** the operator still pays about 0.002 SOL of rent for each
new visitor's test USDC account. A visitor needs one extra step, getting
SOL from Solana's faucet, before their first trade.

**Rejected:** a smaller SOL amount per visitor (still drains the shared
wallet); making visitors create their own USDC account first (saves 0.002
SOL each but adds a signature before anyone can try the demo).

## D-066 The plan in plain words on the ticket, and one name for each thing

**Context:** a walk through the trade flow as a newcomer (2026-12-08) found
the plan was explained clearly only inside the curve editor and the confirm
dialog. The ticket showed it as chips (`-2.4% → 3.5x`) and an unlabelled
mini chart. The main benefit (what you keep at the stop against a normal
trade) was two small rows among nine. Preset descriptions were hover-only,
so phones never showed them, and there was no way to turn protection off
from the ticket, although a curve without marks is a normal trade (D-051).
The same order was called stop-loss, floor and stop; a step down "sold"
part of the position, which reads as selling the trader's money.

**Decision:**

- The ticket lists the plan in words ("If SOL falls to $58.93 (-2.4%) →
  3.5x", first four levels, then "Show all"), ending with the stop-loss.
- Protection has four choices, Off first. Off sends a curve with no levels;
  if its leverage can't survive to the stop, the ticket offers the highest
  that can. The chosen style's one-line summary is always visible.
- A box under the plan shows "If your stop hits, you keep" against "A
  normal trade would keep", and what protection saves. The confirm dialog
  says the same.
- One home for the curve: the mini chart and the bottom panel's "Leverage
  curve" and "What if" tabs are gone; Customize (the editor) has both, and
  "Describe it" stays on the ticket as the simple way in.
- Words: stop-loss everywhere a trader reads it; "position cut by" and
  "position grew by" for steps; "automation fees" for the crank's tips; the
  first-run tour is one worked example (how protection works, your
  stop-loss, what you keep, make it yours).
- The position page shows what a normal trade would keep at the stop under
  "If stop hits", and a gap of under 0.5% of the deposit against a normal
  trade (a step's fee) in grey rather than red.

**Consequence:** no change to the program, SDK or crank. Tests:
`planSteps`, Off in `deriveTrade`, and the browser suites for the tour and
"Describe it" on the new wording.

## D-067 The replay page is removed

**Context:** the replay page (M8) played saved and live Phoenix history
through the curve for a normal perp and Ramphub Perp. The owner decided
the product reads more simply without it (2026-12-08).

**Decision:** `/replay`, its components, `lib/replay.ts`,
`lib/replayData.ts`, the saved candles in `public/replay/`,
`scripts/replay-snapshot.mjs` and their tests are removed, along with the
header link and the landing page's link to it. The landing page's worked
example (the demo player) stays. The `v0.8-replay` tag still marks where it
was, if it is ever wanted back.

## D-068 The simulated market shows Phoenix's live order book, for reference

**Context:** the simulated venue (local and the devnet demo) had no order
book, so the panel said so and the ticker and market menu showed "n/a" for
depth, although the product is built on Phoenix and its prices follow
Phoenix's.

**Decision:** on the simulated venue the order book panel, the ticker's
"Depth ±1%" and the market menu read Phoenix's live book from its public
API, marked as a reference: the demo's trades fill on the simulated
market, not against it. It refreshes every 5 s (2 s for a venue that
trades against its book). One recent book per market is shared by every
caller, the menu reads its markets one at a time, and when Phoenix
rate-limits (429) the last book is kept for up to 30 s.

**Consequence:** each visitor's browser calls Phoenix's API directly, about
once every 5 s per open trade page. On the local stack, the price feed
polls Phoenix from the same address, so some requests are refused; the
kept book covers them.

## D-069 No test controls on the page; test money from Add funds

**Context:** a floating "Test controls" panel on every page funded the
wallet and moved prices. Visitors don't need to move prices, and the
panel covered the page and looked like a development tool.

**Decision:** the panel is removed. On the devnet demo and the local
cluster, the **Add funds** dialog starts with a test-funds box: a
**Get 1,000 test USDC** button (the control API's `/fund`; on the local
cluster it also sends 10 SOL) and, on devnet, a **Get free devnet SOL**
link to Solana's public faucet (D-065). Prices are moved only through the
control API (`/price`, `/live`), from a terminal or the browser tests.
Next's development badge is off in every build, so `NEXT_PUBLIC_DEMO` and
the `?demo` tab are gone.

**Consequence:** the hosted control API still accepts price moves, within
its band and rate limits, for recording a demo against devnet.
