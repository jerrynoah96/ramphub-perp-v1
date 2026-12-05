//! The program against real Phoenix, Ember and Hawkeye binaries on the Rise
//! LiteSVM localnet fixture (SOL market, $150, maker levels and spline).
//!
//! Run with `scripts/test-integration.sh`; see `phoenix_common` for how the
//! protocol binaries are provided. Each test skips when they are missing.
#![cfg(not(feature = "stub-venue"))]

mod phoenix_common;

use phoenix_common::*;
use phoenix_rise::ix::types::Direction;
use ramphub_perp::error::{CURVE_ERROR_BASE, RamphubError};
use ramphub_perp::events::StepAction;
use ramphub_perp::params::{CheckpointParam, CurveSettings, PullbackParam};
use ramphub_perp::state::policy::PolicyStatus;
use solana_instruction::AccountMeta;

const ENTRY: f64 = 150.0;
const COLLATERAL: u64 = 100 * USDC;

/// Asset id of the market, as the program recorded it.
fn asset_id(h: &PhoenixHarness, keys: &PolicyKeys) -> u32 {
    h.policy(keys).asset_id
}

#[test]
fn create_policy_opens_isolated_position_with_native_floor() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let curve = h.long_curve(ENTRY);
    let (keys, meta) = h.open_policy("owner-open", COLLATERAL, curve.clone());

    // Collateral left the owner's wallet and nothing stayed in the
    // authority's token accounts.
    assert_eq!(h.token_balance(&keys.owner_usdc), 9 * COLLATERAL);
    assert_eq!(h.token_balance(&keys.authority_usdc), 0);
    assert_eq!(h.token_balance(&keys.authority_phoenix), 0);

    // An 8x long in the isolated child, sized from equity.
    let policy = h.policy(&keys);
    assert_eq!(policy.status(), Some(PolicyStatus::Active));
    assert_eq!(policy.child_trader, keys.child_trader.to_bytes());
    assert_eq!(policy.parent_trader, keys.parent_trader.to_bytes());
    assert_eq!(policy.effective_multiplier, 800);
    let lots = h.child_lots(&keys, policy.asset_id);
    assert!(lots > 0, "long position opened");
    assert_eq!(lots, policy.position_base_lots);
    // Sized at 8x the equity before the trade; the fill's spread and fee
    // then lower equity, so leverage on the new equity is a little higher.
    let notional = lots as u128 * policy.last_price as u128 * policy.tick_size as u128;
    let sized_x100 = notional * 100 / COLLATERAL as u128;
    assert!(
        (790..=800).contains(&sized_x100),
        "8x of the deposit, got {sized_x100}"
    );
    let leverage_x100 = notional * 100 / policy.last_equity as u128;
    assert!(
        (800..=850).contains(&leverage_x100),
        "about 8x after costs, got {leverage_x100}"
    );

    // One native conditional order: stop below, take-profit above, 100% of
    // the position.
    let orders = h.active_conditionals(&keys);
    assert_eq!(orders.len(), 1);
    let (_, order) = orders[0];
    assert!(order.flags().uses_percent());
    assert_eq!(order.percent(), 100);
    assert_eq!(order.asset_id(), policy.asset_id);
    assert_eq!(
        order.less_trigger_order().trigger_price().as_inner(),
        curve.stop_price
    );
    assert_eq!(
        order.greater_trigger_order().trigger_price().as_inner(),
        curve.take_profit_price
    );

    let events = step_events(&meta);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].action, StepAction::Open as u8);
    assert_eq!(events[0].base_lots_after, lots);
}

#[test]
fn create_policy_requires_an_onboarded_trader() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (owner, owner_usdc) = h.new_owner("owner-new", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-new", owner_usdc, 1);
    let params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY));

    // No Phoenix parent trader at all.
    expect_error(
        h.send(vec![h.create_policy_ix(&keys, &params)], "owner-new"),
        RamphubError::TraderNotReady as u32,
    );
    // Registered but without trading capabilities.
    h.onboard(&keys, false);
    expect_error(
        h.send(vec![h.create_policy_ix(&keys, &params)], "owner-new"),
        RamphubError::TraderNotReady as u32,
    );
    assert_eq!(h.token_balance(&owner_usdc), 10 * COLLATERAL);
}

#[test]
fn rebalance_steps_down_with_a_reduce_only_order_and_keeps_the_floor() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-down", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    let lots_before = h.child_lots(&keys, asset);
    let vault_before = h.lamports(&keys.tip_vault);

    h.move_price(ENTRY * 0.975);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepDown as u8);
    assert_eq!(event.multiplier_before, 800);
    assert_eq!(event.multiplier_after, 700);
    assert_eq!(event.tip_paid, 5_000);
    assert_eq!(h.lamports(&keys.tip_vault), vault_before - 5_000);

    let lots_after = h.child_lots(&keys, asset);
    assert!(lots_after > 0 && lots_after < lots_before, "partial close");
    assert_eq!(lots_after, event.base_lots_after);
    assert_eq!(h.policy(&keys).position_base_lots, lots_after);
    // The floor was replaced, still one order on 100% of the position.
    let orders = h.active_conditionals(&keys);
    assert_eq!(orders.len(), 1);
    assert_eq!(orders[0].1.percent(), 100);
}

#[test]
fn rebalance_rejects_a_no_op_without_paying_a_tip() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    // No mark fired, so the spread paid on opening, which moved leverage a
    // little, calls for nothing (D-051).
    let (keys, _) = h.open_policy("owner-noop", COLLATERAL, h.long_curve(ENTRY));
    let vault_before = h.lamports(&keys.tip_vault);
    let policy_before = h.policy(&keys);
    h.move_price(ENTRY);
    expect_error(h.crank(&keys), RamphubError::NothingToDo as u32);
    assert_eq!(h.lamports(&keys.tip_vault), vault_before);
    assert_eq!(h.policy(&keys).step_counter, policy_before.step_counter);
}

#[test]
fn rebalance_steps_up_with_an_increase_order() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-up", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    let lots_before = h.child_lots(&keys, asset);

    h.move_price(ENTRY * 1.025);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepUp as u8);
    assert_eq!(event.multiplier_after, 850);
    assert!(h.child_lots(&keys, asset) > lots_before);
    assert_eq!(h.active_conditionals(&keys).len(), 1);
}

#[test]
fn repeated_resizes_reuse_conditional_order_slots() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-churn", COLLATERAL, h.long_curve(ENTRY));
    // More floor replacements than the account has slots.
    for i in 0..12 {
        let price = if i % 2 == 0 {
            ENTRY * 0.975
        } else {
            ENTRY * 1.025
        };
        h.move_price(price);
        expect_ok(h.crank(&keys));
        assert_eq!(h.active_conditionals(&keys).len(), 1, "round {i}");
    }
}

#[test]
fn close_policy_returns_all_collateral_to_the_owner() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-close", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    // Past the cooldown, with a fresh mark price (Phoenix's margin check
    // rejects withdrawals on a stale one).
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY);
    let meta = expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-close"));

    assert_eq!(h.child_lots(&keys, asset), 0);
    assert!(h.active_conditionals(&keys).is_empty());
    let policy = h.policy(&keys);
    assert_eq!(policy.status(), Some(PolicyStatus::Closed));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    // A round trip at an unchanged price costs only the spread and fees:
    // about 6% of the deposit at 8x on the fixture's wide book.
    assert!(
        returned > 90 * USDC && returned < COLLATERAL,
        "returned {returned}"
    );
    assert_eq!(policy.last_equity as u64, returned);
    assert_eq!(h.token_balance(&keys.authority_usdc), 0);
    assert_eq!(h.token_balance(&keys.authority_phoenix), 0);
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::Close as u8);
    assert_eq!(event.equity as u64, returned);

    // Nothing left to collect.
    h.advance_slots(1);
    expect_error(
        h.send(vec![h.close_policy_ix(&keys, 200)], "owner-close"),
        RamphubError::NothingToDo as u32,
    );
}

#[test]
fn close_within_the_deposit_cooldown_collects_the_collateral_later() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-early", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);

    // Closing right away still closes the position and cancels the floor;
    // Phoenix keeps the collateral until its cooldown ends.
    h.advance_slots(1);
    let meta = expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-early"));
    assert_eq!(h.child_lots(&keys, asset), 0);
    assert!(h.active_conditionals(&keys).is_empty());
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closed));
    assert_eq!(h.token_balance(&keys.owner_usdc), 9 * COLLATERAL);
    let close = step_events(&meta)[0];
    assert_eq!(close.action, StepAction::Close as u8);
    assert_eq!(close.equity, 0);

    // Too early to collect: a specific error, not "nothing to do".
    h.advance_slots(1);
    expect_error(
        h.send(vec![h.close_policy_ix(&keys, 200)], "owner-early"),
        RamphubError::WithdrawalPending as u32,
    );

    // After the cooldown the same instruction forwards everything.
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY);
    let meta = expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-early"));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    assert!(
        returned > 90 * USDC && returned < COLLATERAL,
        "returned {returned}"
    );
    let collect = step_events(&meta)[0];
    assert_eq!(collect.action, StepAction::Withdraw as u8);
    assert_eq!(collect.equity as u64, returned);
    assert_eq!(h.token_balance(&keys.authority_usdc), 0);
    assert_eq!(h.token_balance(&keys.authority_phoenix), 0);
}

#[test]
fn native_stop_closes_without_the_crank_and_the_owner_withdraws() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let curve = h.long_curve(ENTRY);
    let (keys, _) = h.open_policy("owner-stop", COLLATERAL, curve);
    let asset = asset_id(&h, &keys);
    h.ping_conditionals(&keys);

    // Price gaps through the stop with no crank running; liquidity is
    // refreshed around the new price by the spline.
    h.move_price(ENTRY * 0.92);
    let (index, _) = h.active_conditionals(&keys)[0];
    expect_ok(h.execute_conditional(&keys, index, Direction::LessThan));
    assert_eq!(h.child_lots(&keys, asset), 0, "floor closed the position");

    // The next crank records the floor hit and hands over to the owner.
    let meta = expect_ok(h.crank(&keys));
    let floor = step_events(&meta)[0];
    assert_eq!(floor.action, StepAction::FloorHit as u8);
    assert_eq!(floor.tip_paid, 0);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closing));

    // The owner gets back exactly the equity left after the stop. (The
    // fixture keeps its maker bids near $150 when the oracle moves, so the
    // stop fills there rather than at the trigger.)
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY * 0.92);
    expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-stop"));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    assert!(returned > 0);
    assert_eq!(returned, floor.equity as u64);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closed));
}

/// A gap below the stop and past the trade slippage bound (1%): the only
/// bids are at $138.00, under the $138.10 that a 1% bound below the $139.50
/// stop allows. The native stop still fills in full, because its own
/// execution bound is wide (DECISIONS.md D-028).
#[test]
fn native_stop_fills_after_a_gap_past_the_trade_slippage() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-gap", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    h.ping_conditionals(&keys);
    h.move_price(ENTRY * 0.92);
    h.place_maker_bids(&[(138.0, 20.0)]);
    let (index, _) = h.active_conditionals(&keys)[0];
    expect_ok(h.execute_conditional(&keys, index, Direction::LessThan));
    assert_eq!(h.child_lots(&keys, asset), 0, "the floor closed everything");

    let meta = expect_ok(h.crank(&keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::FloorHit as u8);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closing));
}

/// Past the stop with no executor running: the next rebalance closes the
/// position itself and pays the crank for it.
#[test]
fn rebalance_closes_past_the_stop_when_the_floor_did_not_fire() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-past", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    h.move_price(ENTRY * 0.92);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::FloorHit as u8);
    assert_eq!(event.base_lots_after, 0);
    assert!(event.tip_paid > 0);
    assert!(event.equity > 0);
    assert_eq!(h.child_lots(&keys, asset), 0);
    assert!(h.active_conditionals(&keys).is_empty(), "floor cancelled");
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closing));
}

#[test]
fn rebalance_rejects_substituted_venue_accounts() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-spoof", COLLATERAL, h.long_curve(ENTRY));
    h.move_price(ENTRY * 0.975);
    let crank = h.ctx.add_signer("crank", 10_000_000_000);
    let base = h.rebalance_ix(&crank, &keys);
    let btc_orderbook =
        phoenix_rise_litesvm_test::parse_pubkey(&h.ctx.market("BTC").orderbook).unwrap();
    let fake = solana_pubkey::Pubkey::new_unique();

    // Tail offsets (after the 8 fixed accounts): 4 perp asset map,
    // 5 orderbook, 7 parent, 8 child, 3 global config, 0 Phoenix program.
    for (offset, replacement) in [
        (5, btc_orderbook),
        (4, fake),
        (7, fake),
        (8, fake),
        (3, fake),
        (0, fake),
        (1, fake),
    ] {
        let mut ix = base.clone();
        ix.accounts[8 + offset] = AccountMeta::new(replacement, false);
        let result = h.send(vec![ix], "crank");
        assert!(result.is_err(), "offset {offset} accepted");
        let code = custom_error(&result);
        assert!(
            code == Some(RamphubError::InvalidVenueAccounts as u32)
                || code == Some(RamphubError::InvalidAccountKey as u32),
            "offset {offset}: {code:?}"
        );
    }
    // The genuine accounts still work.
    expect_ok(h.send(vec![base], "crank"));
}

// ---------------------------------------------------------------------------
// The remaining rebalance rules on the real binaries (also covered on the
// simulated venue in stub_rebalance.rs and stub_lifecycle.rs).
// ---------------------------------------------------------------------------

/// 5x with levels at -5% and +5%, so leverage drifts a long way before a
/// level is crossed.
fn wide_curve(h: &PhoenixHarness) -> CurveSettings {
    CurveSettings {
        side: 0,
        start_multiplier: 500,
        stop_price: h.ticks(ENTRY * 0.91),
        take_profit_price: h.ticks(ENTRY * 1.15),
        checkpoints: vec![
            CheckpointParam {
                price: h.ticks(ENTRY * 0.95),
                multiplier: 300,
            },
            CheckpointParam {
                price: h.ticks(ENTRY * 1.05),
                multiplier: 600,
            },
        ],
        recovery_buffer_bps: 50,
        band_bps: 0,
        safety_margin_bps: 200,
        pullback: None,
    }
}

// LiteSVM's failure type is large; the harness returns it as is.
#[allow(clippy::result_large_err)]
fn step(h: &mut PhoenixHarness, keys: &PolicyKeys, usd: f64) -> TxResult {
    h.move_price(usd);
    h.crank(keys)
}

/// D-051: only the owner's marks change the position. From entry down to
/// just above the -5% level leverage climbs from 5x to about 9x, yet nothing
/// is traded and no tip is paid; the level then steps it down.
#[test]
fn between_marks_nothing_is_resized_however_far_leverage_drifts() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let curve = wide_curve(&h);
    let (keys, _) = h.open_policy("owner-marks", COLLATERAL, curve);
    let lots = h.policy(&keys).position_base_lots;
    let tips = h.lamports(&keys.tip_vault);
    for move_to in [0.99, 0.97, 0.955] {
        expect_error(
            step(&mut h, &keys, ENTRY * move_to),
            RamphubError::NothingToDo as u32,
        );
    }
    assert_eq!(h.lamports(&keys.tip_vault), tips);
    assert_eq!(h.policy(&keys).position_base_lots, lots);

    h.quote_around(ENTRY * 0.945, 100.0);
    let meta = expect_ok(step(&mut h, &keys, ENTRY * 0.945));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepDown as u8);
    assert_eq!(event.multiplier_after, 300);
    assert!(event.tip_paid > 0);
    assert!(h.policy(&keys).position_base_lots < lots);
    assert_eq!(h.active_conditionals(&keys).len(), 1);
}

#[test]
fn peak_only_update_succeeds_without_a_tip() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let curve = wide_curve(&h);
    let (keys, _) = h.open_policy("owner-peak", COLLATERAL, curve);
    let lots = h.policy(&keys).position_base_lots;
    let tips = h.lamports(&keys.tip_vault);

    let meta = expect_ok(step(&mut h, &keys, ENTRY * 1.005));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PeakUpdate as u8);
    assert_eq!(event.tip_paid, 0);
    assert_eq!(h.lamports(&keys.tip_vault), tips);
    let policy = h.policy(&keys);
    assert_eq!(policy.position_base_lots, lots, "no order placed");
    // The peak is the mark the program read (Phoenix blends its mark from the
    // oracle and the book, so it can differ from the oracle by a few ticks).
    assert_eq!(policy.peak_price, event.price);
    assert!(event.price > policy.entry_price);
}

#[test]
fn pullback_caps_after_a_dip_from_the_peak_and_releases_on_a_new_peak() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let mut curve = h.long_curve(ENTRY);
    curve.pullback = Some(PullbackParam {
        trigger_kind: 1,
        trigger_value: h.ticks(1.5),
        multiplier: 500,
    });
    let (keys, _) = h.open_policy("owner-pullback", COLLATERAL, curve);

    // Past the up level: 8.5x, and pullback protection arms.
    let meta = expect_ok(step(&mut h, &keys, ENTRY * 1.025));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepUp as u8);
    assert_eq!(h.policy(&keys).armed, 1);
    let peak = ENTRY * 1.035;
    expect_ok(step(&mut h, &keys, peak));

    // $1.60 below the peak: capped at 5x. (The fixture maker quotes around
    // $150 whatever the oracle does, so quote near each new price.)
    h.quote_around(peak - 1.6, 100.0);
    let meta = expect_ok(step(&mut h, &keys, peak - 1.6));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PullbackCap as u8);
    assert_eq!(event.multiplier_after, 500);
    assert_eq!(h.policy(&keys).pullback_active, 1);

    // A new peak lifts the cap.
    h.quote_around(peak + 1.0, 100.0);
    let meta = expect_ok(step(&mut h, &keys, peak + 1.0));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PullbackRelease as u8);
    assert_eq!(event.multiplier_after, 850);
    assert_eq!(h.policy(&keys).pullback_active, 0);
}

#[test]
fn rebalance_rejects_a_stale_mark_price() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-stale", COLLATERAL, h.long_curve(ENTRY));
    // The config accepts marks up to 25 slots old.
    h.advance_slots(30);
    expect_error(h.crank(&keys), RamphubError::StalePrice as u32);
    // A fresh mark past the first level steps down.
    let meta = expect_ok(step(&mut h, &keys, ENTRY * 0.975));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepDown as u8);
}

#[test]
fn an_unsafe_curve_is_rejected_before_any_money_moves() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (owner, owner_usdc) = h.new_owner("owner-unsafe", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-unsafe", owner_usdc, 1);
    h.onboard(&keys, true);
    // 18x from entry cannot survive to the -2% level.
    let mut curve = h.long_curve(ENTRY);
    curve.start_multiplier = 1_800;
    let params = h.create_params(1, COLLATERAL, curve);
    expect_error(
        h.send(vec![h.create_policy_ix(&keys, &params)], "owner-unsafe"),
        CURVE_ERROR_BASE + 19,
    );
    assert_eq!(h.token_balance(&owner_usdc), 10 * COLLATERAL);
}

#[test]
fn only_the_owner_can_close_and_only_to_their_own_account() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-guarded", COLLATERAL, h.long_curve(ENTRY));
    let (attacker, attacker_usdc) = h.new_owner("attacker", 0);

    // The attacker signs, with their own token account.
    let mut theirs = keys;
    theirs.owner = attacker;
    theirs.owner_seed = "attacker";
    theirs.owner_usdc = attacker_usdc;
    expect_error(
        h.send(vec![h.close_policy_ix(&theirs, 200)], "attacker"),
        RamphubError::NotOwner as u32,
    );

    // The owner signs, but the money would go to the attacker.
    let mut redirected = keys;
    redirected.owner_usdc = attacker_usdc;
    expect_error(
        h.send(vec![h.close_policy_ix(&redirected, 200)], "owner-guarded"),
        RamphubError::InvalidCollateralAccount as u32,
    );
    assert_eq!(h.token_balance(&attacker_usdc), 0);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Active));
}

/// Move Phoenix's perp price to `perp` and the outside spot price to `spot`;
/// Phoenix blends both into the mark.
fn split_prices(h: &mut PhoenixHarness, perp: f64, spot: f64) -> u64 {
    use phoenix_rise_litesvm_test::{FixtureOraclePriceUpdate, FixturePrice};
    h.move_price(perp);
    h.ctx.update_oracle_prices(&[FixtureOraclePriceUpdate::new(
        h.symbol,
        Some(FixturePrice::from_usd(perp)),
        FixturePrice::from_usd(spot),
    )]);
    use ramphub_perp::venue::phoenix_layout::{find_market, read_market};
    let map =
        phoenix_rise_litesvm_test::parse_pubkey(&h.ctx.fixture.addresses.perp_asset_map).unwrap();
    let data = h.ctx.svm.get_account(&map).unwrap().data;
    let offset = find_market(&data, &h.orderbook().to_bytes()).unwrap();
    read_market(&data, offset).unwrap().mark_price_ticks
}

#[test]
fn rebalance_waits_while_the_mark_strays_from_outside_prices() {
    // D-064: a permissionless resize needs the mark within 1% of the
    // outside spot price.
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-split", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    let lots = h.child_lots(&keys, asset);

    // Phoenix's price well past the first level, the outside price 4% above
    // it: the blended mark crosses the level but sits over 1% below spot.
    let spot = ENTRY * 0.95 * 1.04;
    let mark = split_prices(&mut h, ENTRY * 0.95, spot);
    assert!(
        mark < h.ticks(ENTRY * 0.98),
        "the mark crossed the level: {mark}"
    );
    assert!(
        mark * 101 < h.ticks(spot) * 100,
        "over 1% from spot: {mark}"
    );
    expect_error(h.crank(&keys), RamphubError::PriceUnconfirmed as u32);
    assert_eq!(h.child_lots(&keys, asset), lots, "nothing traded");

    // Within 1%: the step goes ahead.
    split_prices(&mut h, ENTRY * 0.975, ENTRY * 0.975 * 1.005);
    let meta = expect_ok(h.crank(&keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepDown as u8);
}

#[test]
fn closing_past_the_stop_does_not_wait_for_outside_prices() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-split-stop", COLLATERAL, h.long_curve(ENTRY));
    let asset = asset_id(&h, &keys);
    // The mark is past the stop (93%) but about 2% below the outside price.
    let mark = split_prices(&mut h, ENTRY * 0.90, ENTRY * 0.94);
    assert!(mark < h.ticks(ENTRY * 0.93), "past the stop: {mark}");
    let meta = expect_ok(h.crank(&keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::FloorHit as u8);
    assert_eq!(h.child_lots(&keys, asset), 0);
}
