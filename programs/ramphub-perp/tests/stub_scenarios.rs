//! The brief's fixture paths driven through the program with a
//! permissionless crank after every $1 move, compared with (1) an exact
//! lot-rounded replica built on `curve-math` and (2) the expected values
//! under the program's rule, which resizes only at the owner's marks (D-051;
//! the same values as the marks-only scenarios in the shared vectors),
//! within $0.10 because the venue trades whole base lots ($1 of notional at
//! $100). Between marks the crank has nothing to do and is refused.
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use curve_math::eval::{evaluate, initial_state};
use curve_math::rebalance::{ResizeInputs, plan_resize_at_marks, target_notional};
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::StepAction;
use ramphub_perp::params::CurveSettings;
use ramphub_perp::state::policy::PolicyStatus;
use solana_signer::Signer;

const LOT_TOLERANCE: i64 = 100_000; // $0.10

/// Exact replica of the program's sizing: integer lots at TICK_SIZE.
struct Replica {
    curve: curve_math::Curve,
    state: curve_math::CurveState,
    equity: i128,
    lots: i64,
    price: u64,
}

impl Replica {
    fn new(curve: &CurveSettings, collateral: u64) -> Self {
        let params = curve.to_params(ticks(100.0)).unwrap();
        let curve = curve_math::Curve::new(&params).unwrap();
        let state = initial_state(&curve, 2_000);
        let price_per_lot = (ticks(100.0) * TICK_SIZE) as u128;
        let lots = (target_notional(collateral as i128, state.effective_multiplier) / price_per_lot)
            as i64;
        Self {
            curve,
            state,
            equity: collateral as i128,
            lots,
            price: ticks(100.0),
        }
    }

    fn step(&mut self, price: u64) -> (i128, i64) {
        let delta = price as i128 - self.price as i128;
        self.equity += self.lots as i128 * delta * TICK_SIZE as i128;
        self.price = price;
        let price_per_lot = (price * TICK_SIZE) as u128;
        let evaluation = evaluate(&self.curve, &self.state, price, 2_000);
        let plan = plan_resize_at_marks(&ResizeInputs {
            previous_multiplier: self.state.effective_multiplier,
            multiplier: evaluation.multiplier,
            equity: self.equity,
            current_notional: self.lots.unsigned_abs() as u128 * price_per_lot,
            band_bps: self.curve.band_bps,
            min_order_notional: price_per_lot,
        });
        if let Some(plan) = plan {
            self.lots = (plan.target_notional / price_per_lot) as i64;
        }
        self.state = evaluation.state;
        (self.equity, self.lots)
    }
}

/// Run `prices` through program and replica; return the equity after each
/// price (the program's when it stepped, the replica's when no mark fired
/// and the program refused the call with nothing to do).
fn drive(curve: CurveSettings, prices: &[f64]) -> (Harness, Owner, PolicyKeys, Vec<i64>) {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = h.open(&owner, &create_params(1, 100 * USDC, curve.clone()));
    let crank = h.funded_signer();
    let mut replica = Replica::new(&curve, 100 * USDC);
    assert_eq!(h.policy(&keys.policy).position_base_lots, replica.lots);
    let mut equities = Vec::new();
    for &usd in prices {
        let price = ticks(usd);
        h.advance_slots(1);
        h.set_price(price);
        let (equity, lots) = replica.step(price);
        let result = h.rebalance(&crank, &keys);
        if custom_error(&result) == Some(RamphubError::NothingToDo as u32) {
            // No mark fired and no state changed: the position is untouched.
            assert_eq!(h.stub_trader(&keys.trader).base_lots, lots, "lots at {usd}");
            equities.push(equity as i64);
            continue;
        }
        match result {
            Ok(meta) => {
                let event = step_events(&meta)[0];
                assert_eq!(event.equity as i128, equity, "equity at {usd}");
                assert_eq!(event.base_lots_after, lots, "lots at {usd}");
                equities.push(event.equity);
            }
            Err(failure) => panic!(
                "rebalance at {usd}: {:?}\n{}",
                failure.err,
                failure.meta.logs.join("\n")
            ),
        }
    }
    (h, owner, keys, equities)
}

fn usd(value: f64) -> i64 {
    (value * 1_000_000.0).round() as i64
}

fn assert_close(actual: i64, expected: f64, label: &str) {
    assert!(
        (actual - usd(expected)).abs() <= LOT_TOLERANCE,
        "{label}: program {} vs spec {expected}",
        actual as f64 / 1e6
    );
}

#[test]
fn scenario_a_steps_down_to_the_stop() {
    let prices = [99.0, 98.0, 97.0, 96.0, 95.0, 94.0, 93.0, 92.0, 91.0];
    let spec = [
        90.00, 80.00, 70.00, 64.95, 59.90, 56.74, 53.59, 50.44, 48.79,
    ];
    let (mut h, owner, keys, equities) = drive(fixture_curve(), &prices);
    for ((equity, expected), price) in equities.iter().zip(spec).zip(prices) {
        assert_close(*equity, expected, &format!("A at {price}"));
    }
    // The stop executes natively at 90; the owner leaves with about $47.15
    // (the brief's model, resizing after every $1, gives $49.62).
    h.advance_slots(1);
    h.set_price(ticks(90.0));
    let keeper = h.funded_signer();
    expect_ok(h.send(&[h.trigger_ix(&keeper.pubkey(), &keys)], &[&keeper]));
    let crank = h.funded_signer();
    let meta = expect_ok(h.rebalance(&crank, &keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::FloorHit as u8);
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    let returned = h.token_balance(&owner.usdc) as i64 - (900 * USDC) as i64;
    assert_close(returned, 47.15, "A final");
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Closed));
}

/// The price gaps past the stop and the native floor never fires (no
/// executor ran): the next rebalance closes the position itself.
#[test]
fn rebalance_closes_a_position_past_its_stop_when_the_floor_did_not_fire() {
    let prices = [99.0, 98.0, 97.0, 96.0, 95.0, 94.0, 93.0, 92.0, 91.0];
    let (mut h, owner, keys, equities) = drive(fixture_curve(), &prices);
    let equity_at_91 = *equities.last().unwrap();
    h.advance_slots(1);
    h.set_price(ticks(89.0));
    let crank = h.funded_signer();
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::FloorHit as u8);
    assert_eq!(event.base_lots_after, 0);
    assert!(event.tip_paid > 0, "closing is work the crank is paid for");
    assert!(event.equity > 0 && event.equity < equity_at_91);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 0);
    assert_eq!(trader.floor_active, 0);
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Closing));

    // Nothing left to do for the crank; the owner collects the equity.
    h.advance_slots(1);
    assert!(h.rebalance(&crank, &keys).is_err());
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    let returned = h.token_balance(&owner.usdc) as i64 - (900 * USDC) as i64;
    assert_eq!(returned, event.equity);
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Closed));
}

#[test]
fn scenario_b_steps_up_to_take_profit() {
    let prices = [
        101.0, 102.0, 103.0, 104.0, 105.0, 106.0, 107.0, 108.0, 109.0,
    ];
    let spec = [
        110.00, 120.00, 130.00, 145.15, 160.29, 175.44, 200.26, 225.09, 249.91,
    ];
    let (mut h, owner, keys, equities) = drive(fixture_curve(), &prices);
    for (equity, expected) in equities.iter().zip(spec) {
        assert_close(*equity, expected, "B");
    }
    h.advance_slots(1);
    h.set_price(ticks(110.0));
    let keeper = h.funded_signer();
    expect_ok(h.send(&[h.trigger_ix(&keeper.pubkey(), &keys)], &[&keeper]));
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    let returned = h.token_balance(&owner.usdc) as i64 - (900 * USDC) as i64;
    assert_close(returned, 274.74, "B final");
}

#[test]
fn scenario_c_recovers_through_the_buffer() {
    let prices = [99.0, 98.0, 97.0, 96.0, 95.0, 96.0, 97.0, 98.0, 99.0, 100.0];
    let (_h, _owner, _keys, equities) = drive(fixture_curve(), &prices);
    assert_close(*equities.last().unwrap(), 86.99, "C final");
}

#[test]
fn scenario_e_pullback_protects_gains() {
    let mut curve = fixture_curve();
    curve.pullback = Some(pullback(1.0, 500));
    let prices = [
        101.0, 102.0, 103.0, 104.0, 105.0, 106.0, 107.0, 108.0, 107.0, 106.0, 105.0, 104.0, 103.0,
        102.0, 101.0, 100.0,
    ];
    let (_h, _owner, _keys, equities) = drive(curve, &prices);
    assert_close(equities[7], 225.09, "E peak");
    assert_close(*equities.last().unwrap(), 134.76, "E final");
}

#[test]
fn scenario_d_without_pullback() {
    let prices = [
        101.0, 102.0, 103.0, 104.0, 105.0, 106.0, 107.0, 108.0, 107.0, 106.0, 105.0, 104.0, 103.0,
        102.0, 101.0, 100.0,
    ];
    let (_h, _owner, _keys, equities) = drive(fixture_curve(), &prices);
    assert_close(*equities.last().unwrap(), 79.57, "D final");
}
