# Ramphub Perp

**A normal perp gets riskier when you're wrong and safer when you're right.
Ramphub Perp lets you choose the reverse.**

Ramphub Perp is a Solana program that wraps a [Phoenix Perps](https://phoenix.trade)
position in a leverage curve. As the price moves against you, leverage steps
down at price levels you choose; as it moves your way, it steps back up. All
of your money stays in the trade the whole time: leverage changes only by
resizing the position. A stop-loss order always rests on Phoenix, so the
floor holds even if nobody ever touches the position again.

- **On-chain program** (`programs/ramphub-perp`): holds each position in
  its own program-owned, isolated Phoenix trader and enforces the curve.
- **Permissionless crank** (`apps/crank`): anyone can run it; it resizes
  positions when the curve says so and is paid a small tip from the owner's
  tip vault.
- **Read-only indexer** (`apps/indexer`) and **web app** (`apps/web`): a
  trading terminal, position pages, a savings report and a replay of real
  price history.

Status: every milestone is complete on a local Phoenix exchange. The mainnet
smoke test is ready and waits for the owner's approval; see
[What's left before mainnet](#whats-left-before-mainnet).

---

## Contents

- [How the curve works](#how-the-curve-works)
- [Architecture](#architecture)
- [Trust model](#trust-model)
- [Setup](#setup)
- [Running it locally](#running-it-locally)
- [Testing](#testing)
- [3-minute demo script](#3-minute-demo-script)
- [What's left before mainnet](#whats-left-before-mainnet)
- [Roadmap](#roadmap)
- [Repository map](#repository-map)

---

## How the curve works

You open a trade by choosing a market, a side, an amount, a starting
leverage, a stop-loss (required) and a take-profit (optional), then a
protection style: Conservative, Balanced or Aggressive. Each style places
price levels between your entry and your stop (where leverage steps down)
and beyond your entry (where it steps up). Every value can be edited in the
curve editor. Or describe it in your own words ("Describe it"): "halve my
leverage every 3% it falls, add 1x every 4% up, max 10x" builds that curve,
read back in plain words before you trade. Money can come from other chains
too: "Add funds" turns USDC, USDT or ETH on Ethereum, Base, Arbitrum and six
more chains into USDC in your Solana wallet (through Aurora Intents).

Whenever one of your marks fires, the position is resized so that

```
target size = your money × effective leverage
```

where _your money_ is the collateral plus unrealized profit and loss, read
from Phoenix. The **effective leverage** is the lowest of:

1. **The curve:** the levels split the price axis into zones. For a long, a
   down level at price P applies at or below P; an up level at Q applies at
   or above Q; between the innermost levels the starting leverage applies.
   Shorts mirror this.
2. **The recovery buffer:** stepping down is immediate. Once a down level has
   fired, the higher leverage above it returns only when price recovers to
   `P × (1 + buffer)` (default 50 bps), so small oscillations don't flip the
   position back and forth.
3. **Pullback protection (optional):** once any up level has been reached,
   the curve tracks the best price since entry. If price falls a set
   distance below that peak, leverage is capped at the pullback leverage
   until a new peak is made.
4. **The market's maximum leverage.**

**Leverage changes only at your marks** (D-051): a level, the recovery buffer
or pullback protection changing the effective leverage. Between marks the
position size stays as it is, so its leverage moves with the price like a
normal perp's: up when the price moves against you, down when it moves for
you. A trade with no levels is opened once and left alone, like a normal
trade, with its stop and take-profit resting on Phoenix. Reductions are
reduce-only orders; increases are normal orders; both are slippage-bounded.

**Safety is checked zone by zone,** at creation and on every edit. For each
zone, a position sized at the zone's most favourable price must have its
Phoenix liquidation price at least a safety margin (default 2%) beyond the
zone's next adverse boundary. An unsafe curve is rejected with the zone
named and the highest safe leverage suggested. Because nothing trims a
position between marks, every resize is also capped where it lands: if the
crank runs late, or an edit resizes far from where its zone was checked, the
position is sized no larger than what survives to the next boundary.

### The fixture curve

The brief's test fixture: a long with $100 at 10x from $100, frictionless (no
fees, no funding, no buffer), liquidation at zero equity.

| Price               | Leverage |
| ------------------- | -------: |
| $106 and up         |      15x |
| $103 to $105        |      12x |
| $98 to $102         |      10x |
| $96 to $97          |       7x |
| $93 to $95          |       5x |
| $91 to $92          |       3x |
| Stop at $90         |        — |
| Take-profit at $110 |        — |

Money in the account after each $1 step, as Ramphub Perp trades it:
resized only at the levels (both the Rust and the TypeScript curve math
reproduce these from one shared vector file, `test-vectors/curve-math.json`,
to within a cent, and the program matches them on the simulated venue):

| Scenario | Path                                                                  | Ramphub Perp                                                                       | Resizes | A normal 10x perp  |
| -------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------: | ------------------ |
| A        | $100 down to the $90 stop                                             | 90.00, 80.00, 70.00, 64.95, 59.90, 56.74, 53.59, 50.44, 48.79, **47.15**           |       3 | **0** (liquidated) |
| B        | $100 up to the $110 take-profit                                       | 110.00, 120.00, 130.00, 145.15, 160.29, 175.44, 200.26, 225.09, 249.91, **274.74** |       2 | **200**            |
| C        | 100, 99, 98, 97, 96, 95, back up to 100                               | **86.99**                                                                          |       4 | **100**            |
| D        | Up to $108 and back to $100, pullback off                             | peak 225.09, **79.57**                                                             |       4 | **100**            |
| E        | Same path, pullback on (trigger $1 below peak, cap 5x, armed at $103) | **134.76**                                                                         |       3 | **100**            |
| F        | Up to $108, down to $104, up to $110, pullback on / off               | **249.11** / **262.82**                                                            |       4 | **200**            |

The brief specified the same scenarios with the position resized back to
its target after every $1 move (band 0). The curve math keeps that model
and its numbers as a reference. It ends a little higher on each of these
paths, because it trims the position as the price falls and adds to it as
the price rises between levels, but it trades far more often (10 resizes
instead of 3 in scenario A), and these tables leave out fees and tips:

| Scenario | Path                                                                  | Ramphub Perp                                                                       | A normal 10x perp  |
| -------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------ |
| A        | $100 down to the $90 stop                                             | 90.00, 80.91, 72.65, 67.41, 62.49, 59.21, 56.06, 53.04, 51.31, **49.62**           | **0** (liquidated) |
| B        | $100 up to the $110 take-profit                                       | 110.00, 120.89, 132.74, 148.21, 165.31, 184.20, 210.27, 239.74, 273.04, **310.62** | **200**            |
| C        | 100, 99, 98, 97, 96, 95, back up to 100                               | **91.82**                                                                          | **100**            |
| D        | Up to $108 and back to $100, pullback off                             | peak 239.74, **85.73**                                                             | **100**            |
| E        | Same path, pullback on (trigger $1 below peak, cap 5x, armed at $103) | **146.21**                                                                         | **100**            |
| F        | Up to $108, down to $104, up to $110, pullback on / off               | **255.83** / **282.88**                                                            | **200**            |
| G        | Recovery buffer: 10x above $98.50, 7x at or below, buffer 50 bps      | 7x at 98.50, 98.60, 98.70 and 98.90; back to 10x at **98.9925**                    | —                  |

Scenario C shows the cost of protection in a chop: stepping down and back up
loses a little against a perp that never resized. Scenarios D and E show
what pullback protection is for. The brief's band test (a resize only when
leverage leaves a 10% band, exactly once when it does) and the safety test
(the fixture curve passes; 15x in the starting zone is rejected with 11.7x
suggested) are in the same vector file, with fee-enabled variants.

### Presets

The presets are built per market and always pass the safety check for that
market's maximum leverage and maintenance margin.

| Style        | Steps down                                                                                                 | Steps up                     | Pullback                        |
| ------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------- |
| Conservative | to 70%, 45% and 25% of the starting leverage, at a quarter, half and three quarters of the way to the stop | to 110% and 125%             | 1% below the peak, cap at 60%   |
| Balanced     | to 70% and 40%, at 30% and 60% of the way to the stop                                                      | to 120%, 140% and 160%       | 1.5% below the peak, cap at 80% |
| Aggressive   | to 60%, halfway to the stop                                                                                | to 125%, 150%, 175% and 200% | none                            |

---

## Architecture

```mermaid
flowchart LR
  subgraph User
    W[Wallet]
    UI[Web app<br/>apps/web]
  end
  subgraph Solana
    P[Ramphub Perp program<br/>programs/ramphub-perp]
    PDA[Policy PDA<br/>+ authority PDA<br/>+ tip vault]
    subgraph Phoenix
      PX[Phoenix Eternal<br/>orderbook, margin,<br/>conditional orders]
      EM[Ember<br/>USDC to Phoenix collateral]
      HK[Hawkeye<br/>margin views]
      FL[Flight<br/>builder fee, optional]
    end
  end
  CR[Crank<br/>apps/crank]
  IX[Indexer<br/>apps/indexer]
  API[(Phoenix public API<br/>display only)]

  W -- signs --> UI
  UI -- create, edit, close --> P
  CR -- permissionless rebalance --> P
  P -- owns --> PDA
  P -- CPI: deposit, orders, floor,<br/>withdraw to owner only --> PX
  P -- CPI --> EM
  P -- CPI: equity --> HK
  P -- CPI --> FL
  IX -- reads --> P
  UI -- reads --> IX
  UI -. candles, book, funding .-> API
  PX -. executes the native stop .-> PX
```

- **One program-owned trader per policy.** The authority PDA
  `["authority", policy]` is the Phoenix trader authority, and positions live
  in an isolated child subaccount, so one protected trade cannot affect
  another (D-006).
- **Collateral path.** Owner USDC → authority → Ember → Phoenix child on
  open; the reverse on close, ending only in the owner's USDC account
  (D-017).
- **Prices.** The program reads Phoenix's own mark price from its perp asset
  map and rejects stale ones (D-008); equity comes from Hawkeye's margin view
  (D-009).
- **The floor.** One Phoenix position conditional order covering 100% of the
  position carries the stop and the take-profit. It is replaced in the same
  instruction as every resize, so it is never missing, and Phoenix executes
  it without any crank (D-016, D-028).
- **Steps are events,** emitted through a self-CPI, not accounts (D-012).
- **Compute.** The largest instruction uses 330,445 compute units; a resize
  with its floor replacement fits one transaction with room to spare
  (D-035).

Every non-trivial decision is recorded, with alternatives, in
[`DECISIONS.md`](DECISIONS.md).

---

## Trust model

The full analysis is in [`THREAT_MODEL.md`](THREAT_MODEL.md). In short:

**The program enforces:**

- Only the owner can edit, close or withdraw, and money leaves only to the
  owner's own USDC account. No admin key can move funds.
- Every account passed in is validated against Phoenix's global
  configuration, the policy and its PDAs.
- Curves are safe zone by zone before any money moves.
- Stale prices are rejected; every order is slippage-bounded.
- A rebalance that changes nothing fails; at most one resize per slot; a tip
  is paid only for real work.
- The floor covers the whole position after every step.

**Phoenix enforces:** custody, matching, margin, liquidation, funding, the
mark price, and executing the native stop and take-profit.

**The config admin** can only set the price staleness limit (bounded), the
Flight protocol fee (at most 10 bps) and builder, and pause _new_ policies.
Rebalances, edits, closes and tip withdrawals cannot be paused.

**Trusted, and not enforced in code:** the program's upgrade authority
(should be a multisig or removed before real funds), and Phoenix itself.

**Known residual risk:** a price gap larger than the safety margin can still
cause losses beyond the curve's intent, and a gap of more than 50% through
the stop leaves the native floor unfilled until a rebalance or the owner
closes.

**Off-chain components** (crank, indexer, web app) hold no custody and no
special permission. Market data from Phoenix's public API is display only.

---

## Setup

Requirements: macOS or Linux, Rust 1.89+, Node 22, pnpm 10, and network
access to a Solana mainnet RPC (to fetch Phoenix's program binaries, which
are not redistributed) and to `perp-api.phoenix.trade` (live prices).

```sh
pnpm install
scripts/install-hooks.sh       # pre-commit: gitleaks, rustfmt, clippy, prettier, eslint
scripts/install-solana.sh      # pinned Agave 4.2.2 (cargo-build-sbf, solana-test-validator) in .tools/
source scripts/env.sh          # puts the pinned toolchain first on PATH
```

Phoenix's mainnet binaries (Phoenix Eternal, Ember, Hawkeye, Flight) are
dumped from mainnet on first use and cached for 24 hours in `.phoenix-bpf/`.
Set `PHOENIX_MAINNET_RPC_URL` to use your own RPC.

---

## Running it locally

```sh
scripts/dev-local.sh
```

This builds what is missing and starts, on one machine:

| Service     | Address                 | What it is                                                                                                                                                                            |
| ----------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Validator   | `http://127.0.0.1:8899` | `solana-test-validator` running a **local Phoenix exchange**: Phoenix's real mainnet programs and the Ramphub Perp program, with mainnet's gating, leverage tiers and margin settings |
| Control API | `http://127.0.0.1:8788` | Mirrors Phoenix's live prices and order book into the local exchange every 2 seconds; test faucet; hold a price by hand                                                               |
| Crank       | —                       | Rebalances every active policy                                                                                                                                                        |
| Indexer     | `http://127.0.0.1:8787` | Policies and steps                                                                                                                                                                    |
| Web app     | `http://localhost:3000` | The trading terminal                                                                                                                                                                  |

Orders on the local exchange fill through Phoenix's own matching engine
against a copy of the live book, with Phoenix's fees and margin (D-027). The
money is test USDC from the faucet. `LOCALNET_VENUE=stub scripts/dev-local.sh`
runs an in-program simulated exchange instead, with no network needed.

Logs go to `.localnet/logs/`. Ctrl-C stops everything.

---

## Testing

```sh
cargo test -p ramphub-curve-math        # curve math, fixtures A–G, band, safety, property tests
scripts/test-program.sh                   # program on the simulated venue: 32 tests + instruction-sequence property tests
scripts/test-integration.sh               # program on the real Phoenix, Ember, Hawkeye and Flight binaries (37 tests: both sides, SOL, BTC and ETH)
pnpm -r test                              # TypeScript: curve math (278), SDK, crank, indexer, local cluster, admin, web
cd apps/web && npx playwright test        # browser tests against the running local stack, desktop and 375 px
```

CI (`.github/workflows/ci.yml`) runs all of these except the browser suite
on every push, the real-Phoenix suite included, plus a gitleaks scan of the
whole history, formatting, lints and type checks (D-038).

The Rust and TypeScript curve math share `test-vectors/curve-math*.json`,
so they cannot drift. The browser suite covers opening a trade in under two
minutes and at most six clicks, editing a level, every validation error and
its fix, a position's full life (step down, step up, pullback cap, floor
resized each time, close in two clicks, savings report), the replay page,
and WCAG AA with axe in both themes.

---

## 3-minute demo script

Start the stack with `scripts/dev-local.sh` and open
<http://localhost:3000>. To record it, start it as
`NEXT_PUBLIC_DEMO=1 scripts/dev-local.sh` (no development badge) and open
the recorded tab with `?demo` (for example
<http://localhost:3000/trade?demo>): that tab hides the test controls, so
move prices from a second tab.

**0:00. The idea.** The landing page's one line, then the chart of leverage
by price: a normal 10x perp's leverage climbs as price falls toward
liquidation; Ramphub Perp's steps down. Press play on the demo: in a fall
to the stop, the normal perp is liquidated while Ramphub Perp keeps about
half the money.

**0:30. Open a trade.** Go to **Trade**. This is Phoenix's live SOL market:
real candles, the real order book, live funding. Connect a wallet, use
_Test controls_ to get test USDC. Type $100. The stop is suggested for the
leverage; the chart shows it, the levels where leverage steps down and up,
and the zones between them. Pick **Balanced**. The ticket says what you'd
leave with if the stop hit now, next to what a normal perp would leave.
Click **Long SOL**, then **Open protected trade**: Phoenix fills it against
the order book.

**1:15. Watch it work.** On the position page, open _Test controls_ and
move SOL down 3%. Within seconds the crank steps leverage down. The step
appears on the chart and in the timeline, with a link to the transaction,
and the stop order now covers the smaller position. Move it back up: leverage
returns. Move it 5% above entry: it boosts, and pullback protection arms. Dip
1.5%: the cap applies. Press _Back to live_ and SOL follows the real market
again.

**2:15. Close.** Click **Close**, then **Close and withdraw**: the position
is sold, and the USDC lands back in the wallet. The savings report compares
the outcome with a normal perp opened at the same time with the same money.

**2:40. Replay.** Open **Replay**: weeks of real SOL, BTC or ETH history
played through the same math for a normal perp and Ramphub Perp with
pullback protection off and on. Change the style, the stop or the opening
day and press play.

---

## What's left before mainnet

Nothing here deploys to mainnet or spends real money; each step is the
owner's to take ([`BLOCKERS.md`](BLOCKERS.md)):

1. **Deploy keypair and upgrade authority (B-005).** Generate the program
   keypair, then run `scripts/deploy/deploy.sh`. It does a verifiable build
   and deploy, creates the lookup table, and hands the upgrade authority to
   a Squads multisig, which then creates the config itself (D-039). It is a
   dry run unless you pass `--execute`, and it was rehearsed end to end with
   a real Squads multisig on a local validator.
2. **Mainnet smoke test (B-007).** `ramphub-admin smoke` onboards the
   trade's Phoenix trader through Phoenix's public API, then opens, steps
   down, steps up and closes a 15 USD trade (hard limit 20 USD). It was
   rehearsed on the local Phoenix exchange and waits for your approval.
3. **An independent audit** before real users' funds. [`AUDIT.md`](AUDIT.md)
   is the package for it: scope, invariants with where each is enforced and
   tested, and where to look hardest.

Mainnet Phoenix is gated, but no grant from Ellipsis Labs is needed: each
trade's trader is enabled through Phoenix's public builder onboarding API
(D-037). Phoenix granting the program an onboarding permission (B-003) is
an optional improvement.

---

## Roadmap

Out of scope for v1, in no particular order:

- Efficiency-ratio chop detection (pause step-ups in a choppy market).
- Multi-venue routing.
- Jupiter and Pacifica adapters.
- Funding-rate hedges.
- Options as crash insurance against gaps.
- Pooled vaults.
- Fiat on-ramps.
- TradingView Advanced Charts in the terminal once licensed (B-006).

---

## Repository map

| Path                                                            | What it is                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `programs/ramphub-perp`                                         | The Solana program (Pinocchio); `venue/phoenix.rs` (Phoenix CPI) and `venue/stub.rs` (simulated exchange for tests) |
| `crates/curve-math`                                             | The curve engine in Rust (no_std), used by the program                                                              |
| `packages/curve-math-ts`                                        | The same engine in TypeScript, for the app, crank and replay                                                        |
| `packages/sdk`                                                  | TypeScript SDK: instruction builders, decoders, PDAs, Phoenix venue accounts                                        |
| `crates/phoenix-localnet`                                       | Builds the local Phoenix exchange and mirrors the live market into it                                               |
| `apps/localnet`                                                 | `ramphub-localnet`: local cluster, control API, faucet                                                              |
| `apps/crank`                                                    | `ramphub-crank`: the permissionless crank                                                                           |
| `apps/indexer`                                                  | `ramphub-indexer`: read-only SQLite indexer and HTTP API                                                            |
| `apps/admin`                                                    | `ramphub-admin`: config, lookup tables, the mainnet smoke test                                                      |
| `apps/web`                                                      | The Next.js web app                                                                                                 |
| `deploy`                                                        | Container images and compose for the crank and indexer; `OPERATIONS.md` runbook                                     |
| `scripts/deploy/deploy.sh`                                      | The program deploy: verifiable build, Squads multisig handover (dry run by default)                                 |
| `test-vectors`                                                  | Shared vectors for the Rust and TypeScript curve math and the SDK's encodings                                       |
| `DECISIONS.md`, `THREAT_MODEL.md`, `BLOCKERS.md`, `PROGRESS.md` | Decisions, threat model, items waiting on the owner, milestone log                                                  |
