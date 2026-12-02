//! Taking part of a trade out (D-053) on the simulated venue.
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::StepAction;
use ramphub_perp::state::policy::PolicyStatus;

fn setup() -> (Harness, Owner, PolicyKeys) {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = h.open(&owner, &create_params(1, 100 * USDC, fixture_curve()));
    (h, owner, keys)
}

#[test]
fn taking_out_a_share_keeps_the_leverage_and_resizes_the_floor() {
    let (mut h, owner, keys) = setup();
    // Up to 102 (no mark): $120 of money behind 1,000 lots, 8.5x.
    h.advance_slots(1);
    h.set_price(ticks(102.0));
    let before = h.token_balance(&owner.usdc);
    let ix = h.partial_close_ix(&owner.pubkey(), &keys, &owner.usdc, 2_500);
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PartialClose as u8);
    assert_eq!(event.base_lots_before, 1000);
    assert_eq!(event.base_lots_after, 750);
    // A quarter of $102 + $20 - nothing in fees: $30 to the wallet.
    assert_eq!(event.equity, (30 * USDC) as i64);
    assert_eq!(h.token_balance(&owner.usdc) - before, 30 * USDC);

    let policy = h.policy(&keys.policy);
    assert_eq!(policy.status(), Some(PolicyStatus::Active));
    assert_eq!(policy.position_base_lots, 750);
    assert_eq!(
        policy.collateral_deposited,
        75 * USDC,
        "PnL baseline scaled"
    );
    // Same leverage as before: 750 lots at $1.02 on $90 is 8.5x.
    assert_eq!(policy.last_equity, (90 * USDC) as i64);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 750);
    assert_eq!(trader.floor_active, 1);
    assert_eq!(trader.floor_size_lots, 750);
}

#[test]
fn the_curve_carries_on_after_a_partial_close() {
    let (mut h, owner, keys) = setup();
    let ix = h.partial_close_ix(&owner.pubkey(), &keys, &owner.usdc, 5_000);
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(h.policy(&keys.policy).position_base_lots, 500);
    // The mark at 97 steps the smaller trade down to 7x of what is left.
    let crank = h.funded_signer();
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepDown as u8);
    // $50 - 500 lots * $0.03 = $35; 7x at $0.97 a lot = 252 lots.
    assert_eq!(event.base_lots_after, 252);
}

#[test]
fn only_the_owner_can_take_money_out_and_only_to_their_account() {
    let (mut h, owner, keys) = setup();
    let attacker = h.new_owner(0);
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    let ix = h.partial_close_ix(&attacker.pubkey(), &keys, &attacker.usdc, 5_000);
    expect_error(
        h.send(&[ix], &[&attacker.keypair]),
        RamphubError::NotOwner as u32,
    );
    let ix = h.partial_close_ix(&owner.pubkey(), &keys, &attacker.usdc, 5_000);
    assert!(h.send(&[ix], &[&owner.keypair]).is_err());
    assert_eq!(h.token_balance(&attacker.usdc), 0);
    assert_eq!(h.stub_trader(&keys.trader).base_lots, 1000);
}

#[test]
fn shares_that_take_nothing_or_everything_are_refused() {
    let (mut h, owner, keys) = setup();
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    for share in [0, 10_000, 5] {
        // 5 bps of 1,000 lots rounds to nothing.
        let ix = h.partial_close_ix(&owner.pubkey(), &keys, &owner.usdc, share);
        expect_error(
            h.send(&[ix], &[&owner.keypair]),
            RamphubError::InvalidAmount as u32,
        );
    }
}

#[test]
fn a_thin_book_refuses_a_partial_close_instead_of_taking_less() {
    let (mut h, owner, keys) = setup();
    h.set_liquidity(100);
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    let ix = h.partial_close_ix(&owner.pubkey(), &keys, &owner.usdc, 5_000);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::InsufficientLiquidity as u32,
    );
    assert_eq!(h.stub_trader(&keys.trader).base_lots, 1000);
}

#[test]
fn a_waiting_limit_cannot_be_partly_closed() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let mut params = create_params(1, 100 * USDC, fixture_curve());
    params.limit_price = ticks(98.0);
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &params);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    let keys = PolicyKeys::new(&owner.pubkey(), 1);
    h.advance_slots(1);
    h.set_price(ticks(99.0));
    let ix = h.partial_close_ix(&owner.pubkey(), &keys, &owner.usdc, 5_000);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::PolicyNotActive as u32,
    );
}
