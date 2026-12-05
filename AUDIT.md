# Audit package

The starting point for an independent security review of Ramphub Perp: what
is in scope, what the code must guarantee, where each guarantee is enforced
and tested, and where we think a reviewer's time is best spent. Background:
[`README.md`](README.md) (how the product works),
[`THREAT_MODEL.md`](THREAT_MODEL.md) (threats and trust model) and
[`DECISIONS.md`](DECISIONS.md) (every design decision, with references below
as D-xxx).

No external review has happened yet. Record the commit the review starts
from here: `________`. The program has not been deployed to mainnet.

## Scope

**In scope: on-chain code** (counts are non-blank, non-comment lines,
excluding unit-test modules)

| Path                                       | Lines | What it is                                                                                                             |
| ------------------------------------------ | ----: | ---------------------------------------------------------------------------------------------------------------------- |
| `programs/ramphub-perp/src` (minus `stub`) | 4,207 | The Solana program, Pinocchio 0.9.3                                                                                    |
| `crates/curve-math/src`                    | 1,465 | The curve engine (no_std): evaluation, recovery buffer, pullback, resize rules, per-zone safety validation, resize cap |

Most of the program's surface is in `venue/phoenix.rs` (Phoenix CPI) and the
four files that read or write Phoenix's formats in place:
`phoenix_layout.rs`, `phoenix_conditional.rs`, `phoenix_flight.rs` and
`phoenix_preferences.rs`.

**Out of scope, with one check requested:** `venue/stub.rs` (541 lines) is a
simulated exchange for tests, compiled only with the `stub-venue` feature.
Please confirm that a build without the feature contains none of it, and
that nothing else depends on the feature (`lib.rs` dispatch,
`venue/mod.rs`).

**Optional, off-chain** (no custody, no permissions, but they shape what a
wallet signs):

- `packages/sdk/src/onboarding.ts`: the check run on Phoenix's onboarding API
  answer before the user's wallet signs it (D-037).
- `apps/admin/src/squads.ts`: transactions the multisig is asked to approve
  (D-039).
- `apps/web/lib/actions.ts`: the instructions the web app asks a wallet to
  sign.

**The `phoenix-beta` feature** (D-041) swaps only the Phoenix-specific
address constants in `venue/phoenix.rs` and `venue/phoenix_flight.rs` for
Phoenix's beta deployment. Please confirm that nothing else depends on it.

**External dependencies, trusted rather than reviewed:** Phoenix Eternal,
Ember, Hawkeye and Flight (Ellipsis Labs), and the Rise SDK crates 0.9.0
that define their formats (D-054).

## The instructions

| Instruction         | Signer                          | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize_config` | The program's upgrade authority | Creates the global config; the signer becomes the admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `update_config`     | Config admin                    | Staleness limit (1 to 1,500 slots), Flight fee (at most 10 bps) and builder, pause new policies                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `set_admin`         | Admin and new admin             | Hands over the admin role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `create_policy`     | Owner                           | Validates the curve, creates the policy, tip vault and the authority PDA's Phoenix traders (parent and isolated child), moves USDC → Ember → Phoenix, opens the position, places the floor and take-profit                                                                                                                                                                                                                                                                                                                        |
| `rebalance`         | Anyone                          | Reads Phoenix's mark (rejects stale), updates peak and pullback state, resizes only when one of the owner's marks fired, capped where it lands (D-051) and never past Phoenix's first leverage tier (D-050), replaces the floor, pays the policy's tip by filled share; a call that changes nothing fails; at most one resize per policy per slot; past the stop or the take-profit it closes reduce-only if the native order missed (D-028); `record_only` saves the state without trading when Phoenix refuses a resize (D-048) |
| `update_curve`      | Owner                           | Edits the curve with the same validation, then rebalances                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `close_policy`      | Owner                           | Closes reduce-only, cancels the floor, withdraws everything to the owner's USDC account; re-runnable while Phoenix's deposit cooldown holds funds (`WithdrawalPending`)                                                                                                                                                                                                                                                                                                                                                           |
| `partial_close`     | Owner                           | Sells a share of the position reduce-only, resizes the floor, withdraws the same share of the money to the owner's USDC account (D-053)                                                                                                                                                                                                                                                                                                                                                                                           |
| `top_up_tips`       | Anyone                          | Adds SOL to a policy's tip vault (not after close)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `withdraw_tips`     | Owner                           | Returns the tip vault to the owner, after close                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `emit_event`        | Event authority PDA             | Self-CPI carrying step events (D-012); refuses any other caller                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Invariants

Each is enforced on-chain; the tests named run on the simulated venue (stub)
and/or against Phoenix's real binaries (real).

1. **Only the owner's account receives money.** Collateral leaves only to
   the policy owner's own USDC account, and tips only to the owner. The
   owner must sign. _Where:_ `close_policy.rs`, `partial_close.rs`,
   `tips.rs` (`NotOwner`,
   `InvalidCollateralAccount`). _Tests:_
   `only_the_owner_can_withdraw_and_only_to_their_account` (stub),
   `only_the_owner_can_close_and_only_to_their_own_account` (real), and
   attacker operations after every random state in `stub_properties.rs`.
2. **No admin path to funds.** The config admin and the upgrade-authority
   check touch only the config. `UpdateConfigParams` has no field that
   reaches a policy, vault or trader. _Where:_ `instructions/config.rs`
   (D-015). _Tests:_ `stub_config.rs`.
3. **Every account is what it claims.** Program ids, Phoenix's global
   configuration, perp asset map, arenas, mints and vaults are checked against
   the global configuration and Ember's state. The market is found by locating
   it in the perp asset map, the policy's traders must match the policy, and
   every PDA must match its seeds (D-018). _Where:_ `checks.rs`, `pda.rs`,
   `venue/phoenix.rs`. _Tests:_ `rebalance_rejects_substituted_venue_accounts`
   (real), `rebalance_rejects_wrong_venue_accounts` (stub).
4. **Unsafe curves never open, and no resize lands unsafe.** At creation and
   on every edit, each zone's liquidation price, sized at its most
   favourable price, must sit past the zone's next adverse boundary by the
   safety margin (D-014), which the program requires to be at least 1%
   (D-060). Leverage changes only at the owner's marks, and
   every resize is capped so it survives to its zone's next boundary from
   where it lands (D-051). _Where:_ `crates/curve-math/src/safety.rs`
   (`validate_safety`, `safe_multiplier_at`), `engine.rs`. _Tests:_
   curve-math vectors and property tests;
   `an_unsafe_curve_is_rejected_before_any_money_moves` (real);
   `a_late_resize_far_from_its_mark_is_capped_to_stay_safe`,
   `a_curve_edit_keeps_the_minimum_safety_margin` (stub).
5. **Stale prices are refused.** A mark older than the config's limit makes
   `rebalance` fail (`StalePrice`, D-008), and a permissionless step also
   needs the mark within 1% of the outside spot prices Phoenix stores
   (`PriceUnconfirmed`, D-064); the admin can set that limit
   between 25 and 150 slots (D-061). _Where:_ `fresh_market` in
   `engine.rs`. _Tests:_ `rebalance_rejects_a_stale_mark_price` (real), stale
   tests and `the_price_age_limit_stays_within_its_bounds` (stub),
   `rebalance_waits_while_the_mark_strays_from_outside_prices` (real).
6. **Every order is bounded.** Trades are bounded by the policy's slippage
   (at most 3%, D-049; the owner's own close up to 10%), tightened for an
   order a permissionless caller triggers so its worst fill costs at most
   5% of equity (D-059), the native stop down to the position's liquidation price
   and never more than 50% past its trigger (D-028, D-047), and the
   take-profit by the policy's slippage. _Where:_ `slippage_limit`,
   `permissionless_slippage_bps`, `FLOOR_SLIPPAGE_BPS`. _Tests:_
   `native_stop_fills_after_a_gap_past_the_trade_slippage` (real).
7. **The floor always covers the whole position.** After every resize, the
   floor and take-profit are replaced in the same instruction, as one
   conditional order on 100% of the position (D-016, D-035). _Where:_
   `set_floor` in `venue/phoenix.rs`. _Tests:_ every real step test asserts
   one active order at 100%; `repeated_resizes_reuse_conditional_order_slots`;
   the property test's invariant (stub).
8. **The crank can't grief or be paid for nothing.** A rebalance that
   changes nothing fails (`NothingToDo`), and at most one resize per policy
   per slot is allowed (`AlreadyResizedThisSlot`). The tip is set by the
   owner, paid only when an order filled and in proportion to the filled
   share, from that policy's vault, never below the vault's rent minimum.
   A record-only call pays nothing and never changes the multiplier on
   record, so it can't skip a resize (D-048). _Where:_ `rebalance.rs`, `pay_tip`.
   _Tests:_ `rebalance_rejects_a_no_op_without_paying_a_tip`,
   `peak_only_update_succeeds_without_a_tip` (real).
9. **The crank can't choose a trade.** Size and direction come only from the
   curve, the policy's state and Phoenix's mark and equity, and a trade
   happens only when one of the owner's marks fired (D-051). The
   caller supplies only accounts, which are checked (invariant 3).
10. **Arithmetic is checked and rounds toward the user's safety.** Target
    notional and lot counts round down, slippage limits round toward the
    mark, and the safety check's liquidation prices round toward the
    position. _Where:_ `math.rs`, `crates/curve-math` (`rebalance.rs`,
    `safety.rs`). _Tests:_ curve-math property tests and
    250 random Rust/TypeScript differential cases.
11. **Risk-reducing orders never depend on Flight.** A wrong builder or a
    Flight outage cannot stop a step down, a pullback cap or a past-stop
    close; only orders that add risk require Flight when it is enabled.
    _Where:_ `market_order` in `venue/phoenix.rs`. _Tests:_
    `a_broken_flight_builder_never_stops_a_step_down` (real).
12. **Closing always works for the owner.** Neither a crank nor a pause is
    needed; it is re-runnable until everything is withdrawn, and it still
    works when Phoenix has closed and tombstoned the market, once the
    position is settled (D-046). _Tests:_ close tests on both venues,
    including within Phoenix's deposit cooldown;
    `a_tombstoned_market_does_not_lock_the_collateral` (real).
13. **The position stays where the curve was validated.** It never grows
    past Phoenix's first leverage tier, whose leverage the curve assumes
    (D-050), and past the take-profit it is closed like past the stop.
    _Where:_ `cap_position_lots` in `math.rs`, `close_past_trigger` in
    `engine.rs`. _Tests:_ `a_step_up_stops_at_the_first_leverage_tier`,
    `rebalance_takes_profit_past_the_take_profit_when_it_did_not_fire` (real).

## Where to look hardest

1. **In-place encoding of Phoenix instructions.** The conditional order
   (`phoenix_conditional.rs`, written in place because the Rise CPI wrapper
   drops the system program, D-021) and Flight's order wrapper
   (`phoenix_flight.rs`). Unit tests compare them byte for byte with Rise
   0.9.0's builders; a Phoenix upgrade could change the format
   (`scripts/phoenix-programs.mjs` notices one, D-054). The same holds for
   `phoenix_preferences.rs` (`update_trader_preference_bits`).
2. **Reading Phoenix accounts at fixed offsets** (`phoenix_layout.rs`):
   trader positions, the perp asset map, the global config, tiers and risk
   parameters. Equity comes from Hawkeye's return data. Each layout is tested
   against Rise's views, but a review should confirm what happens when an
   account is shorter or a different version.
3. **The PDA authority's signing.** Which CPIs the policy's authority PDA
   signs, with which seeds, and whether any account combination can make it
   sign for another policy (`venue/phoenix.rs`, `pda.rs`).
4. **`close_policy` across its states** (Active → Closing → Closed, and
   `WithdrawalPending` while Phoenix's cooldown holds funds), including
   partial fills of the closing order.
5. **The past-trigger close in `rebalance`** (D-028): past the stop or the
   take-profit it closes reduce-only and hands over to the owner. Check it can't be triggered early or
   repeated for profit.
6. **Tip accounting** (`pay_tip`): the vault's rent floor, and top-ups
   racing with closes.
7. **Sizing and rounding** at the boundaries: minimum order size, lot
   rounding, and zero or negative equity.
8. **Flight fee routing** (D-019): the fee goes only to the configured
   builder, capped at 10 bps.

## Known and accepted risks

- **Price gaps** larger than a zone's safety margin can lose more than the
  curve intends, and the native stop executes up to 50% past its trigger
  (THREAT_MODEL.md "Price gaps", D-028).
- **Phoenix is trusted** for custody, matching, margin, liquidation, the mark
  price and executing conditional orders.
- **The program is upgradeable.** The deploy hands the upgrade authority to a
  Squads multisig with a time lock (D-039); making it immutable after the
  audit is an option.
- **SBPF v0 build.** SIMD-0500, pending on mainnet, will stop v0 deploys;
  later upgrades then need a tested v3 build (D-039).
- **Onboarding depends on Phoenix's public API**, off-chain. If it is down,
  new trades can't open; existing ones are unaffected (D-037). The optional
  delegated path spends a limited Phoenix permission anyone can use up by
  opening trades (REVIEW.md L-8).
- **A crank can sandwich its own resize** up to the policy's slippage, at
  most 3% of the resize (REVIEW.md L-6, D-049).

## Build, test, reproduce

Toolchain: Rust 1.98.1 for host tests (MSRV 1.89), Agave 4.2.2
(`scripts/install-solana.sh`), Node 22 and pnpm 10. The full list is in
README.md "Testing".

```sh
cargo test -p ramphub-curve-math                 # curve math, fixtures, property tests
scripts/test-program.sh                            # simulated venue: 65 tests + instruction-sequence properties
scripts/test-integration.sh                        # real Phoenix, Ember, Hawkeye, Flight binaries: 56 tests
solana-verify build --library-name ramphub_perp \
  --base-image solanafoundation/solana-verifiable-build:4.2.2   # reproducible build
```

Two verifiable builds of commit 231f381 gave identical binaries (executable
hash `c6656d13c4067bf4e8d26361a9cd49f98f502cdb3a2de96ad7b7eba6ca19252f`).
Any change to the program changes it, so rebuild it at the commit sent
for audit.
