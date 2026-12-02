//! Short positions, and the BTC and ETH markets, against the real Phoenix,
//! Ember and Hawkeye binaries (`phoenix_integration.rs` covers longs on SOL).
//!
//! Run with `scripts/test-integration.sh`; each test skips when the protocol
//! binaries are missing (see `phoenix_common`).
#![cfg(not(feature = "stub-venue"))]

mod phoenix_common;

use phoenix_common::*;
use phoenix_rise::ix::types::Direction;
use ramphub_perp::events::StepAction;
use ramphub_perp::params::{CurveSettings, PullbackParam};
use ramphub_perp::state::policy::PolicyStatus;

const COLLATERAL: u64 = 100 * USDC;

/// The fixture's starting prices (`default-localnet.json`).
const SOL: f64 = 150.0;
const BTC: f64 = 100_000.0;
const ETH: f64 = 3_500.0;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Side {
    Long,
    Short,
}

impl Side {
    /// The SOL test curves, with the long's take-profit at +5% so 8.5x stays
    /// safe on BTC's and ETH's margin rules too (at +10% the program allows
    /// at most 8.2x above +2% on the fixture's BTC).
    fn curve(self, h: &PhoenixHarness, entry: f64) -> CurveSettings {
        match self {
            Side::Long => CurveSettings {
                take_profit_price: h.ticks(entry * 1.05),
                ..h.long_curve(entry)
            },
            Side::Short => h.short_curve(entry),
        }
    }

    /// `entry` moved `pct` percent against (`pct > 0`) or for the position.
    fn adverse(self, entry: f64, pct: f64) -> f64 {
        match self {
            Side::Long => entry * (1.0 - pct / 100.0),
            Side::Short => entry * (1.0 + pct / 100.0),
        }
    }

    fn sign(self) -> i64 {
        match self {
            Side::Long => 1,
            Side::Short => -1,
        }
    }
}

/// The policy's position is on `side` and its single native conditional
/// order closes 100% of it: the stop on the adverse leg, the take-profit on
/// the favourable one, both trading against the position.
fn assert_floor(h: &PhoenixHarness, keys: &PolicyKeys, side: Side, curve: &CurveSettings) {
    let policy = h.policy(keys);
    let lots = h.child_lots(keys, policy.asset_id);
    assert_eq!(lots.signum(), side.sign(), "position side");
    assert_eq!(lots, policy.position_base_lots);
    let orders = h.active_conditionals(keys);
    assert_eq!(orders.len(), 1, "one floor order");
    let (_, order) = orders[0];
    assert_eq!(order.percent(), 100);
    assert_eq!(order.asset_id(), policy.asset_id);
    let (stop, take_profit) = match side {
        Side::Long => (order.less_trigger_order(), order.greater_trigger_order()),
        Side::Short => (order.greater_trigger_order(), order.less_trigger_order()),
    };
    assert!(stop.is_active() && take_profit.is_active());
    assert_eq!(stop.trigger_price().as_inner(), curve.stop_price);
    assert_eq!(
        take_profit.trigger_price().as_inner(),
        curve.take_profit_price
    );
    // Closing a long sells; closing a short buys.
    let closes_by_buying = side == Side::Short;
    assert_eq!(stop.flags().is_bid(), closes_by_buying);
    assert_eq!(take_profit.flags().is_bid(), closes_by_buying);
    // The stop accepts any fill on the far side of its trigger (D-028).
    let stop_limit = stop.execution_price().as_inner();
    match side {
        Side::Long => assert!(stop_limit < curve.stop_price),
        Side::Short => assert!(stop_limit > curve.stop_price),
    }
}

/// Open 8x, step down 2.5% against, step up 2.5% in favour, close at the
/// entry price and get every remaining dollar back.
fn full_life(symbol: &'static str, entry: f64, side: Side) {
    let Some(mut h) = PhoenixHarness::setup(symbol) else {
        return;
    };
    let curve = side.curve(&h, entry);
    let (keys, meta) = h.open_policy("owner-life", COLLATERAL, curve.clone());
    assert_eq!(step_events(&meta)[0].action, StepAction::Open as u8);
    let asset = h.policy(&keys).asset_id;
    assert_eq!(h.policy(&keys).effective_multiplier, 800);
    assert_floor(&h, &keys, side, &curve);
    let opened = h.child_lots(&keys, asset).abs();

    h.move_price(side.adverse(entry, 2.5));
    let meta = expect_ok(h.crank(&keys));
    let down = step_events(&meta)[0];
    assert_eq!(down.action, StepAction::StepDown as u8);
    assert_eq!(down.multiplier_after, 700);
    let reduced = h.child_lots(&keys, asset).abs();
    assert!(reduced > 0 && reduced < opened, "{reduced} of {opened}");
    assert_eq!(down.base_lots_after, h.child_lots(&keys, asset));
    assert_floor(&h, &keys, side, &curve);

    h.move_price(side.adverse(entry, -2.5));
    let meta = expect_ok(h.crank(&keys));
    let up = step_events(&meta)[0];
    assert_eq!(up.action, StepAction::StepUp as u8);
    assert_eq!(up.multiplier_after, 850);
    assert!(h.child_lots(&keys, asset).abs() > reduced);
    assert_floor(&h, &keys, side, &curve);

    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(entry);
    let meta = expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-life"));
    assert_eq!(h.child_lots(&keys, asset), 0);
    assert!(h.active_conditionals(&keys).is_empty());
    let policy = h.policy(&keys);
    assert_eq!(policy.status(), Some(PolicyStatus::Closed));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    assert!(returned > 0, "collateral returned");
    assert_eq!(returned, policy.last_equity as u64);
    assert_eq!(step_events(&meta)[0].equity as u64, returned);
    assert_eq!(h.token_balance(&keys.authority_usdc), 0);
    assert_eq!(h.token_balance(&keys.authority_phoenix), 0);
}

#[test]
fn short_on_sol_steps_down_as_price_rises_up_as_it_falls_and_closes() {
    full_life("SOL", SOL, Side::Short);
}

#[test]
fn long_on_btc_steps_down_steps_up_and_closes() {
    full_life("BTC", BTC, Side::Long);
}

#[test]
fn short_on_btc_steps_down_steps_up_and_closes() {
    full_life("BTC", BTC, Side::Short);
}

#[test]
fn long_on_eth_steps_down_steps_up_and_closes() {
    full_life("ETH", ETH, Side::Long);
}

#[test]
fn short_on_eth_steps_down_steps_up_and_closes() {
    full_life("ETH", ETH, Side::Short);
}

#[test]
fn short_at_an_unchanged_price_returns_all_but_costs() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-short", COLLATERAL, h.short_curve(SOL));
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(SOL);
    expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-short"));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    // Only the spread and fees of a round trip at 8x.
    assert!(
        returned > 90 * USDC && returned < COLLATERAL,
        "returned {returned}"
    );
}

/// Price rises through a short's stop with no crank running: Phoenix's
/// executor buys the whole position back.
#[test]
fn short_native_stop_closes_without_the_crank() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-short-stop", COLLATERAL, h.short_curve(SOL));
    let asset = h.policy(&keys).asset_id;
    h.ping_conditionals(&keys);

    h.move_price(SOL * 1.08);
    let (index, _) = h.active_conditionals(&keys)[0];
    // The take-profit leg does not fire on a rise.
    assert!(
        h.execute_conditional(&keys, index, Direction::LessThan)
            .is_err()
    );
    expect_ok(h.execute_conditional(&keys, index, Direction::GreaterThan));
    assert_eq!(h.child_lots(&keys, asset), 0, "floor closed the short");

    let meta = expect_ok(h.crank(&keys));
    let floor = step_events(&meta)[0];
    assert_eq!(floor.action, StepAction::FloorHit as u8);
    assert_eq!(floor.tip_paid, 0);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closing));

    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(SOL * 1.08);
    expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-short-stop"));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    assert!(returned > 0);
    assert_eq!(returned, floor.equity as u64);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closed));
}

/// Past a short's stop with no executor running: the next rebalance buys the
/// position back itself.
#[test]
fn short_rebalance_closes_past_the_stop_when_the_floor_did_not_fire() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-short-past", COLLATERAL, h.short_curve(SOL));
    let asset = h.policy(&keys).asset_id;
    h.move_price(SOL * 1.08);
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

/// For a short the peak is the lowest price: a bounce of more than the
/// trigger off it caps the multiplier, a new low lifts the cap.
#[test]
fn short_pullback_caps_after_a_bounce_from_the_low_and_releases_on_a_new_low() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let mut curve = h.short_curve(SOL);
    curve.pullback = Some(PullbackParam {
        trigger_kind: 1,
        trigger_value: h.ticks(1.5),
        multiplier: 500,
    });
    let (keys, _) = h.open_policy("owner-short-pullback", COLLATERAL, curve);

    // Below the favourable level: 8.5x, and pullback protection arms.
    h.move_price(SOL * 0.975);
    let meta = expect_ok(h.crank(&keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepUp as u8);
    assert_eq!(h.policy(&keys).armed, 1);
    let peak_before = h.policy(&keys).peak_price;
    let low = SOL * 0.965;
    h.move_price(low);
    let meta = expect_ok(h.crank(&keys));
    // A lower price is the short's new peak (the mark the program read).
    let event = step_events(&meta)[0];
    assert_eq!(h.policy(&keys).peak_price, event.price);
    assert!(event.price < peak_before);

    // $1.60 above the low: capped at 5x (the position is bought down).
    let lots = h.policy(&keys).position_base_lots;
    h.quote_around(low + 1.6, 100.0);
    h.move_price(low + 1.6);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PullbackCap as u8);
    assert_eq!(event.multiplier_after, 500);
    assert_eq!(h.policy(&keys).pullback_active, 1);
    assert!(h.policy(&keys).position_base_lots > lots, "short reduced");

    // A new low lifts the cap.
    h.quote_around(low - 1.0, 100.0);
    h.move_price(low - 1.0);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PullbackRelease as u8);
    assert_eq!(event.multiplier_after, 850);
    assert_eq!(h.policy(&keys).pullback_active, 0);
}
