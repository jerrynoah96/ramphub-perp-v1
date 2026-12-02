//! Limit entries (D-052) on the simulated venue: the money goes in, the trade
//! waits for its price, and the permissionless crank opens it there.
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::StepAction;
use ramphub_perp::params::{CreatePolicyParams, UpdateCurveParams};
use ramphub_perp::state::policy::PolicyStatus;
use ramphub_perp::venue::VenueParams;
use solana_signer::Signer;

const TIP: u64 = 5_000;

/// The fixture curve, waiting to buy at `limit`.
fn limit_params(id: u64, limit: f64) -> CreatePolicyParams {
    let mut params = create_params(id, 100 * USDC, fixture_curve());
    params.limit_price = ticks(limit);
    params
}

#[test]
fn a_limit_waits_with_the_money_in_and_opens_at_its_price() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &limit_params(1, 98.0));
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(step_events(&meta)[0].action, StepAction::LimitPlaced as u8);
    let keys = PolicyKeys::new(&owner.pubkey(), 1);
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.status(), Some(PolicyStatus::Pending));
    assert_eq!(
        policy.entry_price,
        ticks(98.0),
        "the curve is anchored at the limit"
    );
    assert_eq!(policy.position_base_lots, 0);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 0);
    assert_eq!(trader.collateral, (100 * USDC) as i64);
    assert_eq!(trader.floor_active, 0);

    // Above the limit: nothing to do, and nothing paid for trying.
    let crank = h.funded_signer();
    let vault = h.lamports(&keys.tip_vault);
    h.advance_slots(1);
    h.set_price(ticks(99.0));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
    assert_eq!(h.lamports(&keys.tip_vault), vault);

    // At the limit: opens at 10x of the money, $1,000 at $0.98 a lot.
    h.advance_slots(1);
    h.set_price(ticks(98.0));
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::Open as u8);
    assert_eq!(event.multiplier_after, 1000);
    assert_eq!(event.base_lots_after, 1020);
    assert_eq!(event.tip_paid, TIP);
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.status(), Some(PolicyStatus::Active));
    assert_eq!(policy.position_base_lots, 1020);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.floor_active, 1);
    assert_eq!(trader.floor_size_lots, 1020);

    // From here it is an ordinary trade: the mark at 97 steps it down.
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    let meta = expect_ok(h.rebalance(&crank, &keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepDown as u8);
}

#[test]
fn a_limit_filled_through_a_mark_opens_at_that_marks_leverage() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = PolicyKeys::new(&owner.pubkey(), 1);
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &limit_params(1, 98.0));
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    // The price gaps from 100 to 96.5, past the limit and the 97 mark.
    let crank = h.funded_signer();
    h.advance_slots(1);
    h.set_price(ticks(96.5));
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::Open as u8);
    assert_eq!(event.multiplier_after, 700);
    // $100 at 7x at $0.965 a lot.
    assert_eq!(event.base_lots_after, 725);
    assert_eq!(h.policy(&keys.policy).latched_level, 1);
}

#[test]
fn a_waiting_limit_can_be_cancelled_for_all_the_money_back() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = PolicyKeys::new(&owner.pubkey(), 1);
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &limit_params(1, 98.0));
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(h.token_balance(&owner.usdc), 900 * USDC);
    h.advance_slots(1);
    h.set_price(ticks(99.0));
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(step_events(&meta)[0].action, StepAction::Close as u8);
    assert_eq!(h.token_balance(&owner.usdc), 1_000 * USDC);
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Closed));
    // Nothing for a crank to open any more.
    let crank = h.funded_signer();
    h.advance_slots(1);
    h.set_price(ticks(98.0));
    expect_error(
        h.rebalance(&crank, &keys),
        RamphubError::PolicyNotActive as u32,
    );
}

#[test]
fn a_limit_the_price_has_already_passed_is_refused() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    // A long wanting to buy at 101 with the mark at 100 would just fill now.
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &limit_params(1, 101.0));
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::InvalidLimitPrice as u32,
    );
    assert_eq!(h.token_balance(&owner.usdc), 1_000 * USDC);
}

#[test]
fn a_waiting_limit_is_not_edited_recorded_or_opened_past_its_stop() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = PolicyKeys::new(&owner.pubkey(), 1);
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &limit_params(1, 98.0));
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    let crank = h.funded_signer();

    let edit = h.update_curve_ix(
        &owner.pubkey(),
        &keys,
        &UpdateCurveParams {
            curve: fixture_curve(),
            max_slippage_bps: 100,
            tip_lamports: 5_000,
            venue: VenueParams::default(),
        },
    );
    h.advance_slots(1);
    h.set_price(ticks(99.0));
    expect_error(
        h.send(&[edit], &[&owner.keypair]),
        RamphubError::PolicyNotActive as u32,
    );
    let record = h.record_ix(&crank.pubkey(), &keys);
    expect_error(
        h.send(&[record], &[&crank]),
        RamphubError::NothingToDo as u32,
    );

    // The price gaps through the limit and the stop: opening there would
    // close at once, so it stays waiting for the owner to cancel.
    h.advance_slots(1);
    h.set_price(ticks(89.0));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Pending));
    assert_eq!(h.stub_trader(&keys.trader).base_lots, 0);
}
