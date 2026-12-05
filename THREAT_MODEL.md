# Threat model

Ramphub Perp is a Solana program (`programs/ramphub-perp`) that holds a
leveraged position on Phoenix Perps for each policy, through a program-owned
trader, and resizes it along the owner's leverage curve. This document lists
what is trusted, what the program enforces, the threats the brief names and
the ones found while building, with each mitigation, what remains, and the
tests that cover it. Decision numbers (D-0xx) refer to `DECISIONS.md`.

## Assets

- **Collateral:** USDC deposited by each owner, held by Phoenix in the
  policy's isolated child trader (via Ember's USDC to Phoenix conversion).
- **Tip balance:** SOL in each policy's tip vault, paid to whoever runs a
  resize.
- **The position itself:** its size, and the native stop-loss and
  take-profit that protect it.

## Actors and what they can do

| Actor                     | Can                                                                                                                                    | Cannot                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Owner                     | Create, edit and close their policies; withdraw tips after closing                                                                     | Act on anyone else's policy                                                                         |
| Anyone (cranks)           | Call `rebalance`, which resizes only when one of the owner's marks fired (D-051); top up tips                                          | Move collateral; choose the order's size or direction; redirect fees; be paid without a resize      |
| Config admin              | Set the staleness limit (25 to 150 slots), the Flight fee (at most 10 bps) and builder, pause new policies, hand over the admin role   | Touch collateral or tips; pause rebalances, curve edits, closes or tip withdrawals; change a policy |
| Program upgrade authority | Replace the program                                                                                                                    | Nothing is enforced against it: see [Upgrade authority](#upgrade-authority)                         |
| Phoenix (Ellipsis Labs)   | Everything an exchange can: hold collateral, match, liquidate, set market parameters, gate traders, run the conditional-order executor | (Out of the program's control)                                                                      |

## Trust model: who enforces what

**Enforced by the program**

- Only the recorded owner can edit, close or withdraw tips, and money leaves
  only to the owner's own USDC account (`NotOwner`,
  `InvalidCollateralAccount`).
- Every account is validated: program ids, Phoenix's global configuration,
  perp asset map, arenas, mints and vaults against the global configuration
  and Ember's state, the market by locating it in the perp asset map, the
  policy's traders against the policy, every PDA by its seeds (D-018).
- Curves are validated for safety at creation and on every edit, zone by zone
  (D-014): an unsafe curve is rejected before any money moves.
- Prices older than the config's limit are rejected (`StalePrice`, D-008).
- Every order is bounded: trades by the policy's slippage (at most 3%; the
  owner's own close up to 10%, D-049), the
  native stop down to where the position would be liquidated anyway, and
  never more than 50% past its trigger (D-028, D-047).
- A rebalance that changes nothing fails (`NothingToDo`); at most one resize
  per policy per slot (`AlreadyResizedThisSlot`); tips are paid only when an
  order was placed, from the policy's own vault, never more than its balance.
- The native floor is replaced in the same instruction as every resize and
  always covers the whole position (D-016, D-035).
- Checked arithmetic throughout; equity and sizes round toward the user's
  safety (`crates/curve-math`, `programs/ramphub-perp/src/math.rs`).

**Enforced by Phoenix**

- Custody of collateral, matching, margin, liquidation, funding.
- The mark price the program reads (oracle prices blended with the book,
  clamped, with staleness rules).
- Executing the native stop and take-profit when the mark crosses them, with
  no Ramphub Perp involvement.
- Refusing withdrawals within its deposit cooldown or on a stale mark.

**Off-chain, untrusted**

- The crank, the indexer and the frontend hold no custody and no special
  permission. The frontend's market data (candles, order book, funding) is
  display only and never read by the program (D-026, D-031).

## Threats

### Crank griefing

_Risk:_ someone calls `rebalance` repeatedly to drain tips or force needless
trading.

_Mitigations:_ the order's size and direction come only from the curve and
the mark price, so a caller cannot choose them, and a resize happens only
when one of the owner's marks changed the leverage (D-051), never on drift.
A call that does not resize earns nothing, and one that changes no state
fails. One resize per
slot. Tips are fixed per policy (set by the owner) and capped by the vault.

_Residual:_ a caller who can move Phoenix's mark (see
[price manipulation](#price-manipulation)) could make the curve resize more
often; each resize is bounded by slippage and pays the taker fee.

_Tests:_ `no_op_rebalance_is_rejected_without_tip`,
`at_most_one_resize_per_slot`, the property test
`any_sequence_keeps_the_invariants_and_the_owner_can_always_close` (a tip is
paid exactly when an order was placed),
`rebalance_rejects_a_no_op_without_paying_a_tip` (real Phoenix).

### Missed peak updates

_Risk:_ pullback protection measures the dip from the best price recorded.
If no crank records a new peak, the trigger is measured from a lower peak.

_Mitigations:_ peak-only updates are accepted without a tip (anyone may pay
the fee to record a peak), and the open-source crank submits them
(`--state-updates all`). When Phoenix refuses a resize (margin, a market
mode, no liquidity, a Flight outage for an increase), the whole call
reverts, so `rebalance` takes a `record_only` flag: it saves the peak,
arming, latch, pullback and up-level state without trading or a tip, and
keeps the multiplier on record so the resize stays due. The crank sends it
when a resize fails (D-048, REVIEW.md L-4).

_Residual:_ fail-safe. A missed peak delays the cap (less protection after a
run-up), never increases leverage. The cap is removed only by a new peak.

_Tests:_ `peak_only_update_succeeds_without_tip` (stub and real Phoenix),
`record_only_keeps_the_peak_and_leaves_the_resize_due` (stub),
`a_broken_flight_builder_never_stops_a_step_down` (real Phoenix: a refused
step up, then record-only), the record-only operation in `stub_properties`,
`pullback_caps_and_releases_on_new_peak`,
`pullback_caps_after_a_dip_from_the_peak_and_releases_on_a_new_peak` (real
Phoenix).

### Price manipulation

_Risk:_ the mark price drives every decision, so moving it could trigger
steps, a stop or a take-profit.

_Mitigations:_ the program reads Phoenix's own mark, the price Phoenix uses
for margin and liquidation. It blends oracle prices with a clamped book mid
under a divergence radius, so moving it means moving the oracles or holding
the book away from them. A permissionless resize, record or limit entry
also needs the mark within 1% of the median of the fresh outside spot
prices Phoenix stores, so a pushed book, or a wider clamp in a later
Phoenix release, cannot move a policy by itself (D-064). Orders are bounded
by slippage. The recovery buffer
stops step-downs and step-ups from flipping on small oscillations. Down
levels latch, and an up level that has applied once returns only past its
buffered threshold (D-045). A price resting on a level therefore causes at
most one resize each way.

_Residual:_ a position here is exposed to manipulation of Phoenix's mark
exactly as any Phoenix position is: a manipulated mark can trigger the stop
or liquidation for everyone. A resize filled within its slippage bound can
be sandwiched up to that bound, including by the caller of `rebalance`
around its own call (REVIEW.md L-6). That is why a policy's slippage is
capped at 3% (D-049); the app uses 1%. Because the owner loses that share
of the traded notional, not of their equity, an order a permissionless
caller triggers is also bounded so its worst fill costs at most 5% of
equity (D-059). The 1% check does not apply to closing past the stop or
the take-profit: Phoenix's native orders act on the same mark, and getting
out comes first. It does not help if the outside prices themselves move.

### Stale prices

_Risk:_ steps taken on an old price.

_Mitigations:_ `rebalance`, `update_curve` and `create_policy` reject a mark
older than `max_price_age_slots` (25 slots, about 10 s, on mainnet). Phoenix
also refuses withdrawals on a stale mark.

_Residual:_ the admin can raise the limit up to 150 slots (about a minute,
D-061); doing so would let steps run on older prices but cannot move
funds.

_Tests:_ `stale_price_is_rejected`, `create_rejects_stale_price_and_entry_bounds`,
`the_price_age_limit_stays_within_its_bounds`,
`rebalance_rejects_a_stale_mark_price` (real Phoenix).

### Leverage between marks

_Risk:_ the owner chose to have leverage change only at their marks
(D-051). Between marks the position size is fixed, so leverage climbs as
the price moves against the trade, as on a normal perp.

_Mitigations:_ the zone check sizes each zone at its most favourable price,
so a fixed position survives the fall to the zone's next boundary (a mark
or the stop) with the safety margin. A resize that lands beyond where its
zone was checked is capped at the highest safe leverage there
(`safe_multiplier_at`), and the native stop rests on Phoenix throughout.

_Residual:_ compared with resizing after every move, a trend between marks
costs a little more on the way down and gains a little less on the way up
(README.md, fixture tables). A capped resize runs below the curve's
leverage until the next mark.

_Tests:_ `between_marks_the_position_is_never_resized`,
`a_policy_without_marks_is_a_normal_trade`,
`a_late_resize_far_from_its_mark_is_capped_to_stay_safe`,
`an_edit_raising_leverage_after_a_rally_is_sized_safely` (stub),
`between_marks_nothing_is_resized_however_far_leverage_drifts` (real
Phoenix), the curve-math properties
`at_marks_the_position_changes_only_when_a_mark_fires` and
`resize_cap_binds_only_where_a_zone_was_not_checked`.

### Price gaps

_Risk:_ the price jumps past one or more levels, or past the stop, between
rebalances.

_Mitigations:_

- Each zone is checked so that, sized at its most favourable price, its
  liquidation price lies a safety margin (default 2%, at least 1% on
  chain, D-060) beyond the next adverse boundary (D-014). Nothing trims a position between marks (D-051),
  so every resize is also capped where it lands: sized no larger than what
  survives to the zone's next boundary with the margin. That covers a crank
  that runs late, an edit far from entry and a pullback release at a new
  peak. A gap smaller than the margin cannot liquidate a position the
  crank had sized.
- The native stop rests on Phoenix and is executed by Phoenix's executor
  without any crank. Phoenix executes it as an immediate-or-cancel order
  that must fill in full within its bound, and a tight bound would leave the
  position open on a gap (D-028). The bound is therefore wide, but no wider
  than the liquidation price of the least leveraged position the curve can
  hold at the stop: past that, a fill returns nothing to the owner. This
  also removes most of the room to sandwich the stop (D-047). On the test
  curve, the bound is 18% below the stop instead of 50%.
- If the mark is at or past the stop and the position is still open, the
  next `rebalance` closes it itself within the policy's slippage bound.

_Residual (stated as the brief requires):_ **a price gap larger than the
safety margin can still cause losses beyond the curve's intent.** The
position may be larger than the curve wanted when the gap happens, or be
liquidated by Phoenix before the stop fills. A gap of more than 50% past the
stop leaves the native floor unfilled; the position then stays open until a
rebalance closes it within its slippage bound or the owner closes it.

_Tests:_ `native_stop_fills_after_a_gap_past_the_trade_slippage` (real
Phoenix; fails with the old 1% bound),
`rebalance_closes_past_the_stop_when_the_floor_did_not_fire` (real Phoenix),
`rebalance_closes_a_position_past_its_stop_when_the_floor_did_not_fire`
(stub), `floor_holds_without_crank_then_owner_withdraws` (a gap through
every level).

### Phoenix outages

_Risk:_ Phoenix halts, its oracle stops updating, or its executor stops.

_Mitigations:_ none can come from this program. Collateral stays in
Phoenix; when the mark goes stale, rebalances fail rather than act on old
prices. The native floor needs Phoenix's executor; the rebalance backstop
needs a fresh mark.

_Residual:_ during an outage nothing can resize, stop or close a position,
as for any Phoenix position. Phoenix may also refuse withdrawals until the
mark is fresh, so a close can fail until it recovers.

_Market closed by Phoenix (REVIEW.md M-3, D-046):_ once Phoenix has settled
the policy's position and tombstoned the market, `close_policy` still
returns the collateral to the owner. Trading on the closed market stays
refused, and while a position remains, closing waits for the settlement.

### Phoenix upgrades

_Risk:_ Phoenix can upgrade its programs at any time. A change to an
account layout, an instruction or a behaviour the program relies on could
make CPIs fail, or change what they do (the 2026 upgrade started copying
the parent's preferences onto isolated children, D-054).

_Mitigations:_ every layout and encoding the program writes in place is
tested byte for byte against the pinned Rise, and the real-Phoenix suites
run on Phoenix's current mainnet binaries. `scripts/phoenix-programs.mjs`
(daily in `.github/workflows/phoenix-watch.yml`) reports any change to
Phoenix's deployed code, so the suites can be re-run before the change
matters. Funds can only reach the owner whatever Phoenix changes: the
program has no instruction that pays anyone else.

_Residual:_ between a Phoenix upgrade and our program's own upgrade through
the multisig, rebalances, closes or withdrawals may fail. Floors already
rest on Phoenix and keep working unless Phoenix's change breaks them too.
Ask Ellipsis Labs for advance notice of upgrades before mainnet.

### Leverage tiers

_Risk:_ Phoenix applies the market's maximum leverage only up to its first
tier's size limit; a larger position falls in a tier with lower leverage
(1x on mainnet), so its liquidation would be much closer than the curve was
validated for (REVIEW.md L-7).

_Mitigations:_ opening and every resize cap the position at the first tier's
limit, read from the perp asset map (D-050). Phoenix counts unrealised
profit in full for margin and liquidation on mainnet (checked 2026-10-07),
which is what the curve math assumes.

_Residual:_ a capped position runs below its target leverage, the safe
direction. If Phoenix lowers a market's limit below an open position, the
next resize shrinks it; until then it sits in the higher tier. If Phoenix
starts discounting unrealised profit, liquidation in profit comes closer
than validated; that needs a curve-math change, not a config change.

_Tests:_ `a_step_up_stops_at_the_first_leverage_tier` (real Phoenix).

### Partial fills

_Risk:_ a thin book fills only part of an order.

_Mitigations:_ a resize records the size actually filled, sizes the floor to
the resulting position, and fails only when nothing fills
(`OrderNotFilled`); the next rebalance continues. The past-the-stop backstop
keeps a floor on any remainder. `close_policy` is all-or-nothing
(`InsufficientLiquidity`), so a close never leaves a partial, unprotected
position; the owner can retry with a wider slippage bound (up to 10%).

_Tests:_ `partial_fill_is_recorded_and_floor_matches_position`; the property
test checks after every operation that the recorded position matches the
venue's and the floor covers exactly the position.

### Compute limits

_Risk:_ a resize, the floor's cancellation and replacement, and the
take-profit do not fit one transaction, leaving a window without a floor.

_Mitigation:_ measured on the real binaries (D-035). The largest instruction
(`create_policy` through Flight) uses 330,445 of 1,400,000 units, and a
resize with its floor replacement 232,352. Everything runs in one
instruction, so the floor is never missing between transactions. The test
fails above 700,000 units.

_Residual:_ transactions carry 30+ accounts and need the venue's address
lookup table on mainnet (`ramphub-admin create-lookup-table`).

### Upgrade authority

_Risk:_ the program is upgradeable. Whoever holds the upgrade authority can
deploy code that does anything the program's PDAs can do, including moving
every policy's collateral.

_Mitigation:_ none in code; it is a deployment decision. The deploy script
(`scripts/deploy/deploy.sh`, D-039) uses a verifiable build. It hands the
upgrade authority to a Squads multisig vault, and the multisig itself
initialises the config, so it is also the admin. The deployer key ends with
no power. A Squads time lock gives users time to leave before an upgrade
lands. Making the program immutable once audited remains an option. The
program id in the repository comes from a development keypair that must be
replaced (BLOCKERS.md B-005).

### Admin key

_Risk:_ the config admin is compromised.

_Mitigations:_ the admin can change only the staleness limit (bounded), the
Flight fee (at most 10 bps) and its builder, and a pause that blocks only new
policies (D-015, D-019). Exits, rebalances, edits and tip withdrawals cannot
be paused. Withdrawals go only to the owner.

- **Flight can't block de-risking.** Orders that only reduce risk never
  depend on Flight, so a wrong builder or a Flight outage cannot stop a step
  down, a pullback cap or a past-stop close. Orders that add risk still
  require Flight when it is enabled (D-044).
- **The staleness limit has a floor.** It can't go below Phoenix's own
  25-slot window, so prices Phoenix considers fresh are never refused.

_Residual:_ a malicious admin could route the (at most 10 bps) Flight fee to
themselves, or raise the staleness limit.

_Tests:_ `stub_config.rs` (admin bounds, upgrade-authority-only
initialisation), `flight_accounts_must_match_the_config`,
`a_broken_flight_builder_never_stops_a_step_down` and
`the_staleness_limit_cannot_go_below_phoenix_window` (real Phoenix).

### Limit entries waiting

_Risk:_ a limit entry (D-052) holds the owner's money in its Phoenix account
with no position and no floor until its price comes.

_Mitigations:_ only the program's own authority can move it (a stranger's
sweep is refused, `IncorrectAuthority`); a permissionless call can only open
it at its price or better, within the policy's slippage, or do nothing;
the owner can cancel at any time for all of it. If the price gaps through
the limit and the stop together, it stays waiting rather than opening into
a loss.

_Residual:_ none beyond Phoenix's own. Since Phoenix's 2026 upgrade the
program sets the child's `disable_collateral_sweep` itself on every open
and refuses the trade if it does not hold (D-054), so the waiting money
cannot be swept to the parent account.

_Tests:_ `stub_limit.rs`, `phoenix_limit_partial.rs`,
`a_new_trades_child_keeps_sweeps_disabled` (`phoenix_audit.rs`).

### Google sign-in (Privy)

_Risk:_ a user who signs in with Google (D-055) trusts Privy and their Google
account. Someone who takes over the Google account, or a failure at Privy,
could sign with that user's wallet. Privy's servers being down stops that
user from signing.

_Mitigations:_ Privy splits the key so that neither Privy nor this app can
sign alone; the app never sees it. The program treats that wallet like any
other: withdrawals go only to it, so a third party still cannot take funds
without signing as the owner. The app checks that what Privy signed is the
message it simulated and showed. Floors rest on Phoenix and hold whatever
happens to the sign-in. Users can export the key to a wallet of their own.

_Residual:_ the security of a Google user's funds is that of their Google
account and of Privy. Browser-wallet users are unaffected.

_Tests:_ `apps/web/test/privy-signer.test.ts`, `apps/web/e2e/login.spec.ts`.

### Deposits from other chains (Aurora Intents)

_Risk:_ money sent from another chain (D-057) passes through Aurora Intents
and NEAR Intents before it reaches the user's Solana wallet. A failure there
can delay it or need a refund; a deposit of the wrong token or on the wrong
network to the address can be lost; a compromised app could show a deposit
address that pays someone else.

_Mitigations:_ the program and its funds are not involved: the USDC lands in
the user's own wallet and only then goes into a trade. The recipient in the
quote is always the connected wallet, and the address is shown with its
network, token, exact amount and minimum received, as Aurora asks. Refunds
go to an address the user enters on the source chain, checked for that
chain's format. The app keeps no funds and no secret (Aurora's key is
public).

_Residual:_ the user trusts Aurora and NEAR Intents for the conversion and
for refunds; this applies only to those who use the tab.

_Tests:_ `apps/web/test/aurora.test.ts`, `apps/web/e2e/deposit.spec.ts`
(stand-in, and `AURORA_LIVE=1` against the real API).

### Theft attempts by other users

_Risk:_ someone closes, edits or withdraws another owner's policy, or sends
the money elsewhere.

_Mitigations:_ owner signature checks on every owner instruction; the
destination must be the owner's USDC account; policy and authority PDAs are
derived from the owner; the venue accounts must match the policy.

A partial close (D-053) follows the same rules: owner only, and only to the
owner's account (`only_the_owner_can_take_money_out_and_only_to_their_account`).

_Tests:_ `only_the_owner_can_withdraw_and_only_to_their_account` (stub),
`only_the_owner_can_close_and_only_to_their_own_account` and
`rebalance_rejects_substituted_venue_accounts` (real Phoenix), and the
property test's attacker operations after every random state.

### Phoenix onboarding and gating

_Risk:_ mainnet Phoenix is gated: a new trader needs Phoenix's onboarding
before it can deposit or trade. By default each trade's trader is enabled
through Phoenix's public onboarding API (D-037), an off-chain service the
wallet signs a transaction for.

_Mitigations:_ before the wallet signs, the SDK accepts only Phoenix's
`register_trader` and `set_trader_capabilities_delegated` for that trade's
own trader, with the wallet signing only as the payer of the registration
(`checkOnboardingResponse`, tested against the live response and tampered
copies). `create_policy` fails cleanly when the trader is not onboarded
(`create_policy_requires_an_onboarded_trader`); no funds move before.

_Residual:_ if the API refuses or is down, new trades cannot open; open
trades, rebalances and closes are unaffected. The wallet pays the trader
account's rent (a few cents).

_Delegated onboarding (REVIEW.md L-8):_ the optional delegated path spends
one use of the onboarder's Phoenix permission per trade, and the client
picks the path, so throwaway trades could use up a limited grant (each costs
its creator fees and unreturned rent). Only new trades through that path are
affected; operators watch the count (deploy/OPERATIONS.md).

_Squatting (REVIEW.md H-2, D-043):_ anyone can register a trader for any
authority. The trade's isolated child therefore sits at a random subaccount
chosen when opening, and an existing child is used only if it is isolated.
Blocking one trade would mean squatting all 100 indexes (about 0.28 SOL)
within seconds; the owner then opens under a new id.

### The deposit cooldown

_Risk:_ Phoenix refuses withdrawals within its deposit cooldown.

_Mitigation:_ `close_policy` closes the position and leaves the collateral
in the parent trader, then forwards it on a later run (`WithdrawalPending`
until then), only ever to the owner (D-017). The Flight fee is waived while
the cooldown runs (D-020). Mainnet's cooldown was 0 when measured.

## Off-chain components

- **Crank:** holds only its own SOL for fees. A malicious or buggy crank can
  only call `rebalance`, which the program constrains as above.
- **Indexer:** read-only. If it lies or is down, the frontend falls back to
  reading the chain.
- **Frontend:** builds transactions that the user's wallet shows and signs.
  The program, not the frontend, enforces where money can go.

## The local Phoenix exchange (development only)

`phoenix-localnet` (D-027) runs Phoenix's real programs locally with
development keys. Its exchange authority, oracle, maker and executor keys
are local and deterministic, and it grants the program's onboarder PDA a
permission Phoenix has not granted on mainnet. None of this applies to
mainnet. Nothing in it is used by the program or by a mainnet deployment.

## Security checklist

| Check                                                              | Where                                                                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Every account validated (ids, owners, PDAs, mints, venue accounts) | D-018; `rebalance_rejects_substituted_venue_accounts`, `rebalance_rejects_wrong_venue_accounts`            |
| Only the owner withdraws, only to their account                    | `close_policy`, `withdraw_tips`; owner-only tests on both venues                                           |
| No admin path to funds                                             | `UpdateConfigParams` has no funds field; D-015                                                             |
| Checked arithmetic, rounding toward safety                         | `math.rs`, `crates/curve-math`; curve-math property tests                                                  |
| Slippage bound on every order                                      | `slippage_limit` on trades, closes and the floor (D-028)                                                   |
| Stale prices rejected                                              | `fresh_market` in `engine.rs`; stale tests on both venues                                                  |
| Curve safety on create and edit                                    | `curve-math` `validate`; unsafe-curve tests on both venues                                                 |
| No-op and repeat-resize griefing blocked                           | `NothingToDo`, `AlreadyResizedThisSlot`                                                                    |
| Floor present after every step                                     | Same-instruction replacement (D-016, D-035); property test invariant                                       |
| Fuzz and property tests                                            | `crates/curve-math` (proptest, 250 differential cases), `tests/stub_properties.rs` (instruction sequences) |
| Secrets                                                            | gitleaks pre-commit hook; keypairs and `.localnet/` git-ignored                                            |
| Upgrade authority                                                  | Scripted: Squads multisig (with time lock) at deploy, rehearsed locally (D-039); immutable later optional  |
