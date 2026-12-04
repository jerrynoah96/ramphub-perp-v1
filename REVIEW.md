# Internal security review, 2026-10-07

An adversarial review of the `ramphub_perp` program and the curve math it
uses, at commit `760f239`. This is **not an independent audit**: the people who
built the code also reviewed it. `AUDIT.md` is the package for an
independent auditor; this review is a pass to find and fix what's cheap to
fix first.

**Method.** Four parallel reviews, each covering one area: access control and
fund flows; the Phoenix integration; the leverage engine and math; and
config, events and dispatch. Every finding was then checked against the
code. Where it mattered, it was reproduced with a test, on Phoenix's real
binaries (`programs/ramphub-perp/tests/phoenix_audit.rs`) or on the curve
math (`crates/curve-math/tests/review.rs`). Those tests encode the correct
behaviour, so they fail until each issue is fixed (they are `#[ignore]`d
until then).

**Status labels:** _Reproduced_ (a test shows it), _Confirmed in code_ (the
path traced end to end), _Plausible_ (our side confirmed; depends on Phoenix
behaviour not yet probed), _Speculative_.

## Summary

No path was found for anyone but the owner to take collateral or tips.
Every token destination is checked against the policy owner, and every
account that can receive value is pinned. The problems found are a safety
check that can be skipped, ways to block trades or protective resizes,
and economic leaks.

| ID   | Severity | Finding                                                                      | Status        |
| ---- | -------- | ---------------------------------------------------------------------------- | ------------- |
| H-1  | High     | Curves with no take-profit and no up level skip the stop-based safety check  | **Fixed**     |
| H-2  | High     | Anyone can register a trade's isolated Phoenix account first                 | **Fixed**     |
| M-1  | Medium   | Admin config (or a Flight outage) stops every protective resize              | **Fixed**     |
| M-2  | Medium   | Up levels have no recovery buffer: price jitter resizes on every crossing    | **Fixed**     |
| M-3  | Medium   | A delisted (tombstoned) market locks the trade's collateral                  | **Fixed**     |
| M-4  | Medium   | The native stop can fill up to 50% past its trigger if sandwiched            | **Fixed**     |
| L-1  | Low      | Sending SOL to the config (or a policy) address first blocks creating it     | **Fixed**     |
| L-2  | Low      | A full tip is paid for any partial fill; band 0 is allowed                   | **Fixed**     |
| L-3  | Low      | After a partial fill the new multiplier is saved and the rest may never fill | **Fixed**     |
| L-4  | Low      | A refused increase reverts the whole call, losing peak and arming updates    | **Fixed**     |
| L-5  | Low      | Nothing closes the position if the take-profit misses on a gap               | **Fixed**     |
| L-6  | Low      | The crank builds the transaction and can sandwich its own resize             | **Mitigated** |
| L-7  | Low      | Phoenix's leverage tiers and unrealised-profit haircut aren't modelled       | **Fixed**     |
| L-8  | Low      | The delegated onboarding permission can be used up by throwaway policies     | Documented    |
| I-\* | Info     | Hardening items, listed at the end                                           | 1, 3, 9 fixed |

## High

### H-1. Curves with no take-profit and no up level skip the stop-based safety check

The safety check sizes each zone at its most favourable price. The start
zone takes that from the first up level or the take-profit. With neither,
it has no sizing price, and `zone_safe` falls back to a check that never
looks at the stop (`crates/curve-math/src/safety.rs:181-190`, `255`, `273`;
the TypeScript mirror does the same). A take-profit is optional, so this is
reachable from `create_policy` and `update_curve`.

**Reproduced** (`a_curve_without_take_profit_must_still_survive_to_its_stop`):
a long at 15x, entry 100, stop 50, no take-profit, on SOL-like risk, is
accepted. The opened position liquidates at **97.18**, so the stop protects
nothing. The short mirror is accepted too. Adding a take-profit of 101 makes
the same curve rejected. This breaks the core promise that unsafe curves
never open.

**Fix:** with no favourable edge, size the start zone at the entry price,
and the last up zone at its own level, and always check against the adverse
boundary. Mirror it in TypeScript and add vectors.

**Fixed:**

- A start zone with no far edge is now sized at the entry price, in Rust and
  TypeScript; the regression test passes.
- The last up zone was already equivalent: its boundary is its own near edge.
- Three of the 250 random cases changed verdict, all shorts that liquidated
  before reaching their own first step down.
- The web app's leverage fix uses `maxSafeStart`, so one click always lands on
  a passing preset. A new test checks this; it fails on the old suggestion.
- Residual, documented in `safety.rs`: above where a zone with no ceiling was
  last sized, the position grows with price, and only band rebalancing bounds
  it.

### H-2. Anyone can register a trade's isolated Phoenix account first

Phoenix's `register_trader` does not need the trader authority to sign. The
program itself registers the child that way. The child's address depends
only on the trade's authority, which is public once the parent is onboarded
(a separate, earlier transaction under the default API path, D-037). When
the child already exists, `open_trader` skips registration and the sync, and
checks only that it is ready (`venue/phoenix.rs:588-605`).

**Reproduced on Phoenix's binaries:**

- Gated exchange, as on mainnet (`squatted_child_on_a_gated_exchange`): an
  outsider registers the child, and `create_policy` then fails with
  `TraderNotReady` for good. A bot watching onboardings could block every
  new trade for the cost of one account's rent each.
- Ungated (`squatted_child_on_an_ungated_exchange`): the trade opens on the
  squatter's account with collateral sweeps left on, so the trade is no
  longer isolated.

Phoenix has no instruction to change a trader's preferences afterwards, so
a squatted account can't be repaired. It also enforces one position for any
subaccount.

**Fix:** let the owner choose the child's subaccount index in
`create_policy` (random, so it is not known before the transaction lands).
Read the child from the policy from then on. If the child exists, accept it
only with sweeps disabled, and sync it when it isn't ready.

**Fixed (D-043):**

- `create_policy` takes a random `child_subaccount` (1 to 100; Rise's limit).
- An existing child is used only if it is isolated, and is synced when not
  enabled. Otherwise the program fails with `ChildTraderUnusable`.
- An existing conditional-orders account must belong to the child and hold 8
  orders.
- Regression tests on Phoenix's binaries:
  - a squat with sweeps on is refused and another index opens (gated and
    ungated);
  - an isolated squat is synced and used;
  - a too-small conditional-orders account is refused;
  - out-of-range indexes are refused.
- Browser-opened trades on the local exchange got children 68, 29, 43
  and 57.
- Follow-up (D-062): the app drew the policy id from the clock, so the
  trade's authority, and every child index under it, could be computed
  ahead of time and all 100 registered first. Policy ids are now 64 random
  bits (`newPolicyId` in the SDK).
- Residual: squatting all 100 indexes costs about 0.28 SOL per targeted
  trade.

## Medium

### M-1. Admin config (or a Flight outage) stops every protective resize

When Flight is enabled, `rebalance` and `update_curve` require it, with no
fallback to a direct order (`state/config.rs:58-72`, `rebalance.rs:68`,
`update_curve.rs:68`, `venue/phoenix.rs:298-307`). THREAT_MODEL.md says the
admin cannot pause rebalances or curve edits.

**Reproduced** (`a_broken_flight_builder_must_not_stop_protective_step_downs`):
after the admin points Flight at an unregistered builder, a step-down fails.
Through the configured builder it fails with `InvalidVenueAccounts`, and
without Flight with `FlightRequired`. Closing still works. The same follows
if Ellipsis pauses Flight or deregisters the builder. A staleness limit of 1
slot (the minimum allowed) is a second lever with the same effect.

**Fix:** route risk-reducing orders (step-downs, pullback caps, past-stop
closes) through Flight when possible, but never require it. Raise the
minimum staleness limit. Correct THREAT_MODEL.md.

**Fixed (D-044):**

- With Flight enabled, only orders that add risk require it. Reduce-only
  orders go straight to Phoenix when the crank leaves Flight out.
- The crank retries without Flight when the Flight route fails to simulate.
- The minimum staleness limit is now 25 slots, Phoenix's own window.
- The regression test now shows a step down succeeding directly under a
  bogus builder, while a step up without Flight is still refused.

### M-2. Up levels have no recovery buffer

The recovery buffer only applies to down levels. An up level applies at
`price >= Q` and stops below it (`crates/curve-math/src/eval.rs:106-129`).
A multiplier change bypasses the band (`rebalance.rs:79-84`), and every
resize pays the tip.

**Reproduced** (`a_price_jittering_on_an_up_checkpoint_steps_at_most_once_each_way`):
a price alternating between 103.00 and 102.99 around an up level at 103
changed the multiplier **20 times in 20 steps**. Each is a resize paying
fees and spread plus a tip, so a price resting on a level bleeds equity
every slot. THREAT_MODEL.md claims the buffer prevents this.

**Fix:** after falling back below an up level, return to it only past
`Q × (1 + buffer)` (mirrored for shorts). This only lowers risk. Consider
minimums for the buffer and the band.

**Fixed (D-045):**

- An up level applies at its price the first time. Once it has applied,
  falling back below it steps down at once, and it returns only at
  `Q × (1 + buffer)`. The effective multiplier is never above the plain
  lookup, so an up level set lower than the zone below applies at once.
- State: `up_level` and `up_max` in the policy's padding (size unchanged),
  reset by a curve edit.
- Tests:
  - the curve-math jitter test (now 2 changes, not 20);
  - a property test over random curves and paths (it fails without the
    buffer);
  - a shared Rust/TypeScript spec vector;
  - a program test: one resize each way, then no resize or tip until
    103.52.
- 11 of the 250 random simulations changed, none with more resizes.
- Not done: minimums for the buffer and band (the owner's settings).

### M-3. A delisted market locks the collateral

Every instruction, `close_policy` included, requires the market to be an
active, non-tombstoned perp in the perp asset map (`venue/phoenix.rs:427-437`,
`phoenix_layout.rs:149-158`).

**Reproduced** (`a_tombstoned_market_must_not_lock_the_collateral`): with
the position already closed by its floor, tombstoning the market makes
`close_policy` fail with `InvalidVenueAccounts`. The collateral and the tips
then stay locked until a program upgrade, though Phoenix itself might allow
the withdrawal.

**Fix:** in `close_policy`, when the market isn't found and the trade holds
no position, skip the trading part and withdraw.

**Fixed (D-046):**

- In funding mode a market that isn't an active perp is accepted, but every
  method that reads the market refuses then.
- `close_policy` withdraws to the owner when the child holds no position in
  any asset, and fails with `PositionStillOpen` otherwise.
- Tests on Phoenix's binaries:
  - the collateral comes back and the policy ends Closed;
  - a remaining position waits for settlement;
  - trading on the closed market is refused.

### M-4. The native stop can fill up to 50% past its trigger if sandwiched

The stop executes as an IOC with a limit 50% past the trigger, so that it
fills on a gap (D-028). Someone who sees Phoenix's executor transaction can
take the bids between the stop and that limit, rest a bid near it, and fill
the whole position there. At 2x or more that takes the owner's entire
collateral. The cost to the attacker depends on book depth. _Plausible;
the bound is confirmed._

**Fix:** derive the bound from the curve, just short of the last zone's
liquidation price, which is enough to beat liquidation. Document the
adversarial case in THREAT_MODEL.md.

**Fixed (D-047):**

- The stop now executes no further than the liquidation price of the least
  leveraged position the curve can hold at the stop, sized at the stop. That
  uses the lowest of all its multipliers, less the band and 1%. The 50% gap
  bound still caps it. Past that price a fill returns nothing to the owner.
- A property test checks the bound never cuts above the true liquidation of
  any such position; it fails without the band slack.
- On Phoenix's binaries, the test curve's stop executes down to 18.2% below
  instead of 50%, and bids below that bound don't take the position. The gap
  tests still fill.

## Low

- **L-1. Sending SOL to an address before it is created blocks creating it.**
  `create_pda_account` refuses an address that holds lamports
  (`checks.rs:74-76`). Sending about 0.001 SOL to the fixed config address
  between deploy and the multisig's `init-config` blocks the config for
  good; only an upgrade recovers it. The same works on a known
  `(owner, policy_id)`, but the client just picks a new id.
  _Fix:_ top up, `allocate` and `assign` instead of `create_account`.
  _Confirmed in code._
  **Fixed:** an address that already holds lamports (system-owned, no data)
  is topped up to rent, then allocated and assigned, signed by the PDA.
  Tests: `a_prefunded_config_address_still_initialises`,
  `a_prefunded_policy_address_still_opens`.
- **L-2. A full tip is paid for any partial fill.** Any fill above 0 lots
  pays the whole tip (`engine.rs:182-204`). On a thin book, one lot per slot
  drains the tip vault. Band 0 is accepted, which makes every one-lot drift
  a tipped resize. _Fix:_ pay the tip in proportion to the filled share, and
  set a minimum band. _Confirmed in code._
  **Fixed:** the tip is paid in proportion to the share of the resize that
  filled, so splitting a resize into partial fills earns at most one tip.
  Band 0 stays allowed: the brief's fixture scenarios run on the program
  with band 0, and every resize it causes is one the owner asked for. The
  app's presets use 10%. Tests: `partial_fill_is_recorded_and_floor_matches_position`
  and the tip invariant in `stub_properties`.
- **L-3. After a partial fill the new multiplier is saved anyway.** With a
  wide band, the remainder then sits inside the band and never fills
  (`engine.rs:182-189`). It stays within the validated drift, so this is not
  a liquidation risk. _Fix:_ save the multiplier only after a full fill.
  _Confirmed in code._
  **Fixed:** a partly filled resize keeps the previous multiplier on record,
  so the next rebalance finishes it whatever the band. Test:
  `a_partly_filled_step_down_finishes_even_inside_the_band`.
- **L-4. A refused increase reverts the whole call.** If Phoenix refuses an
  increase (initial margin, a higher tier), the whole call reverts, and with
  it the new peak and arming. Pullback protection then measures from a stale
  peak. _Fix:_ persist state-only changes separately from the order.
  _Plausible._
  **Fixed (D-048):** a failed CPI cannot be caught, so `rebalance` takes a
  `record_only` flag. It saves the peak, arming, latch, pullback and up-level
  state without trading or a tip, and keeps the multiplier on record, so the
  resize stays due and cannot be skipped this way. A call that records
  nothing is refused. The crank sends it when a resize fails in simulation.
  Tests: `record_only_keeps_the_peak_and_leaves_the_resize_due` (stub),
  `a_broken_flight_builder_never_stops_a_step_down` (Phoenix refuses the
  step up, record-only saves the peak), a record-only operation in
  `stub_properties`, and two crank end-to-end tests.
- **L-5. Nothing closes the position past the take-profit.** If the
  take-profit misses on a gap, the crank keeps resizing above the range the
  top zone was validated for (`engine.rs:144-146` handles only the stop).
  _Fix:_ treat "past the take-profit" like "past the stop". _Plausible._
  **Fixed:** `rebalance` closes the position at the mark once it is at or
  past the take-profit with the position still open, records
  `TakeProfitHit` and hands over to the owner. The crank submits it whatever
  the tip. Tests: `rebalance_closes_past_the_take_profit_when_it_did_not_fire`
  (stub), `rebalance_takes_profit_past_the_take_profit_when_it_did_not_fire`
  (Phoenix).
- **L-6. The crank can sandwich its own resize.** `rebalance` is
  permissionless and the caller builds the transaction. It can move the book
  within the policy's slippage bound (up to 10%) around its own call.
  _Fix:_ a tighter protocol cap for permissionless resizes. _Plausible._
  **Mitigated (D-049):** a policy's slippage, which bounds every order a
  permissionless caller can trigger, is now capped at 3% (was 10%; the app
  uses 1%). The owner's own close keeps up to 10%. What remains is inherent
  to permissionless execution with a bound: a caller can take up to that
  bound of each resize. Test:
  `policy_slippage_is_capped_at_three_percent_and_the_owner_close_at_ten`.
- **L-7. Phoenix's leverage tiers and unrealised-profit haircut aren't
  modelled.** Validation and sizing use tier 0 and full unrealised profit.
  Phoenix applies higher tiers to large positions and may discount positive
  unrealised profit. Liquidation can then come closer than validated.
  Whether this applies on mainnet today depends on Phoenix's parameters,
  which haven't been checked. _Fix:_ read the tier bound and the haircut;
  cap or validate with them. _Plausible, latent._
  **Fixed (D-050):** mainnet checked read-only on 2026-10-07. The
  unrealised-profit factor is 100% for margin and liquidation on every
  market (the lower factor applies only to withdrawals, which happen after
  the position is flat), so there is no haircut to model. Every tier past
  the first is 1x, and the first tier's limit equals the open-interest cap
  (about $38M on SOL, $62M on BTC and ETH). Opening and resizing now cap
  the position at that limit, read from the perp asset map. Phoenix itself
  accepted a position past a lowered limit in the test, so the cap has to
  be ours. Test: `a_step_up_stops_at_the_first_leverage_tier` (Phoenix).
- **L-8. The delegated onboarding permission can be used up.** Each
  `ONBOARD_DELEGATED` create spends the onboarder's Phoenix permission;
  throwaway policies could use it up. The default API path is unaffected.
  _Plausible._
  **Documented:** Phoenix permissions carry `num_signer_actions_remaining`,
  and the creating client chooses the onboarding path, so this is real if
  Phoenix grants a limited delegated permission. It is optional and off by
  default (the app and the smoke test use Phoenix's onboarding API, D-037).
  Each throwaway policy costs fees and the rent of accounts close does not
  return. `deploy/OPERATIONS.md` says to watch the count and switch to the
  API path when it runs low; no code change.

## Informational

1. `conditional_orders` is only checked against its address at creation. In
   later calls an empty substitute makes `cancel_floor` a no-op. Check it
   in `validate()`. **Fixed:** an empty account is accepted only at
   the child's own address; a non-empty one was already checked against the
   child. Test: `an_empty_conditional_orders_substitute_is_refused`
   (Phoenix; without the fix the close left the floor in place).
2. The spline collection is not checked, and Flight `builder_state` is only
   owner-checked. Derive and check both.
3. `Fill.quote_lots` reads the latest return data, which under Flight can be
   the fee transfer's. It's unused today; remove it. **Fixed:**
   removed.
4. Staleness uses the slot the mark was written, not Phoenix's own validity
   rules.
5. `close_policy` doesn't check staleness and needs a full fill in one IOC
   within 10%, so on a thin book the owner can't exit in one call.
6. Accounts load at their exact size and `version` is never read, so a
   layout change needs a migration plan.
7. Rent for the authority's token accounts, the child and the
   conditional-orders account is never returned.
8. The close direction comes from `policy.side` rather than the position's
   sign. That's not reachable today.
9. `update_curve` doesn't check that the owner is writable, though it pays
   for the floor order. A read-only owner just fails. **Fixed:**
   checked up front. Test: `update_curve_needs_a_writable_owner`.
10. `MAX_CPI_ACCOUNTS = 32` would block trading if Phoenix grew past about
    18 arena pages.
11. If a third-party deposit resets Phoenix's deposit cooldown, it could hold
    `WithdrawalPending`. Mainnet's cooldown is 0. Speculative.
12. Receipts label any vanished position `FloorHit` or `TakeProfitHit` from
    the current mark, even after a Phoenix liquidation.
13. Config changes (fee, builder, staleness up to 150 slots) apply to live
    policies. This is documented as a residual in THREAT_MODEL.md.

## Checked and sound

- **Signers and owners.** The owner must sign and match everywhere money
  moves.
- **Destinations.** Withdrawals go only to the owner's USDC account, checked
  by mint, owner and token program.
- **Pinned accounts.** Program ids, Phoenix's global config, the perp asset
  map, arena headers, Ember's state, vault and mints, the global vault and
  the withdraw queue are all pinned.
- **Traders.** The parent and child are checked against the policy after
  creation.
- **PDAs.** All use canonical stored bumps, and no seeds collide.
- **No re-initialisation.**
- **Account loading.** Owner, size and discriminator are checked before
  every cast.
- **State machine.** Active → Closing → Closed, with tips only after close.
- **Tips.** Paid only on a resize, never below the vault's rent.
- **The authority PDA** signs only its own policy's orders, cancels and
  conditional orders.
- **Equity and order sides.** Equity sign and order sides are correct for
  both sides.
- **Slippage directions.** Correct, and so are the floor's legs.
- **Encodings.** They match Rise byte for byte.
- **Events.** They can't be forged.
- **Discriminators.** No collisions.
- **Borsh parsing.** Rejects malformed input.
- **Overflow checks** are on in release.
- **Feature isolation.** The stub venue is unreachable outside its feature.
