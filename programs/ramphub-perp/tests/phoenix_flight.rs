//! Flight routing and program-driven onboarding against the real Phoenix,
//! Flight, Ember and Hawkeye binaries (see `phoenix_common`). Each test skips
//! when the binaries are missing.
#![cfg(not(feature = "stub-venue"))]

mod phoenix_common;

use phoenix_common::*;
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::StepAction;
use ramphub_perp::state::policy::PolicyStatus;
use ramphub_perp::venue::phoenix::ONBOARD_DELEGATED;

const ENTRY: f64 = 150.0;
const COLLATERAL: u64 = 100 * USDC;
const FEE_BPS: u16 = 5;

#[test]
fn flight_routed_orders_pay_the_configured_builder_fee() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    // The builder's registered fee is higher; the program always overrides
    // it with the config fee.
    h.enable_flight("taker1", 20, FEE_BPS);
    let (_, builder_trader) = h.builder.unwrap();
    let builder_before = h.margin(&builder_trader).collateral_quote_lots;

    let (keys, _) = h.open_policy("owner-flight", COLLATERAL, h.long_curve(ENTRY));
    let policy = h.policy(&keys);
    let notional =
        policy.position_base_lots as i128 * policy.last_price as i128 * policy.tick_size as i128;
    let fee = h.margin(&builder_trader).collateral_quote_lots - builder_before;
    let expected = notional * FEE_BPS as i128 / 10_000;
    assert!(
        (fee as i128 - expected).abs() <= expected / 50 + 1,
        "builder fee {fee}, expected about {expected}"
    );

    // A crank that leaves Flight out is rejected while Flight is enabled.
    h.move_price(ENTRY * 0.975);
    let crank = h.ctx.add_signer("crank", 10_000_000_000);
    let mut venue = h.venue_params();
    venue.flight = false;
    expect_error(
        h.send(vec![h.rebalance_ix_with(&crank, &keys, venue)], "crank"),
        RamphubError::FlightRequired as u32,
    );
    let meta = expect_ok(h.crank(&keys));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepDown as u8);

    // Closing never depends on Flight: the owner may leave it out.
    h.advance_slots(1);
    let mut venue = h.venue_params();
    venue.flight = false;
    expect_ok(h.send(
        vec![h.close_policy_ix_with(&keys, 200, venue)],
        "owner-flight",
    ));
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closed));
}

#[test]
fn flight_accounts_must_match_the_config() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    h.enable_flight("taker1", 5, FEE_BPS);
    let (owner, owner_usdc) = h.new_owner("owner-fees", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-fees", owner_usdc, 1);
    h.onboard(&keys, true);
    let params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY));

    // Redirect the fee to another trader account.
    let mut ix = h.create_policy_ix(&keys, &params);
    let builder_trader_index = 10 + 21 + 3;
    ix.accounts[builder_trader_index].pubkey = keys.parent_trader;
    expect_error(
        h.send(vec![ix], "owner-fees"),
        RamphubError::InvalidVenueAccounts as u32,
    );
    expect_ok(h.send(vec![h.create_policy_ix(&keys, &params)], "owner-fees"));
}

#[test]
fn delegated_onboarding_creates_and_enables_the_parent_atomically() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    h.grant_onboarding_permission();
    let (owner, owner_usdc) = h.new_owner("owner-onboard", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-onboard", owner_usdc, 1);
    assert!(h.ctx.svm.get_account(&keys.parent_trader).is_none());

    let mut params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY));
    params.venue.onboarding = ONBOARD_DELEGATED;
    expect_ok(h.send(vec![h.create_policy_ix(&keys, &params)], "owner-onboard"));
    assert!(h.ctx.svm.get_account(&keys.parent_trader).is_some());
    assert!(h.child_lots(&keys, h.policy(&keys).asset_id) > 0);
}
