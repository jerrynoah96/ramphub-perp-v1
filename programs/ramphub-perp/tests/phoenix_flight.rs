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

/// Phoenix fills the order first, then Flight moves the builder fee, so the
/// fee is the configured share of the fill's notional. `notional` is priced
/// at the mark; the fixture keeps its maker levels when the oracle moves, so
/// a fill after a price move can be a few percent away from the mark.
fn assert_fee(fee: i128, notional: i128) {
    let expected = notional * FEE_BPS as i128 / 10_000;
    assert!(
        (fee - expected).abs() <= expected / 20 + 1,
        "builder fee {fee}, expected about {expected}"
    );
}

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

    // The fixture has a 150-slot deposit cooldown, during which Phoenix
    // will not let Flight move the fee out of the new deposit: the opening
    // order goes straight to Phoenix with the fee waived (D-020).
    let (keys, _) = h.open_policy("owner-flight", COLLATERAL, h.long_curve(ENTRY));
    assert_eq!(
        h.margin(&builder_trader).collateral_quote_lots,
        builder_before
    );

    // A crank that leaves Flight out of an order adding risk (a step up) is
    // rejected while Flight is enabled; orders that reduce risk may skip it
    // (REVIEW.md M-1, `a_broken_flight_builder_never_stops_a_step_down`).
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY * 1.025);
    let crank = h.ctx.add_signer("crank", 10_000_000_000);
    let mut venue = h.venue_params();
    venue.flight = false;
    expect_error(
        h.send(vec![h.rebalance_ix_with(&crank, &keys, venue)], "crank"),
        RamphubError::FlightRequired as u32,
    );
    // After the cooldown the step down is routed through Flight and pays.
    h.move_price(ENTRY * 0.975);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepDown as u8);
    let sold = (event.base_lots_before - event.base_lots_after) as i128;
    let notional = sold * event.price as i128 * h.policy(&keys).tick_size as i128;
    let fee = h.margin(&builder_trader).collateral_quote_lots - builder_before;
    assert_fee(fee as i128, notional);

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
fn without_a_deposit_cooldown_the_opening_order_pays_the_fee() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    // Mainnet's setting at the time of writing.
    h.set_deposit_cooldown(0);
    h.enable_flight("taker1", 20, FEE_BPS);
    let (_, builder_trader) = h.builder.unwrap();
    let builder_before = h.margin(&builder_trader).collateral_quote_lots;

    let (keys, _) = h.open_policy("owner-flight", COLLATERAL, h.long_curve(ENTRY));
    let policy = h.policy(&keys);
    let notional =
        policy.position_base_lots as i128 * policy.last_price as i128 * policy.tick_size as i128;
    let fee = h.margin(&builder_trader).collateral_quote_lots - builder_before;
    assert_fee(fee as i128, notional);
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

/// Compute used by each instruction on the real binaries, with mainnet's
/// settings (no deposit cooldown), with and without Flight routing. Every
/// resize places the order and replaces the floor and take-profit in the same
/// instruction; this checks that all of it fits one transaction with room to
/// spare under the 1,000,000 units the clients request (DECISIONS.md D-035).
fn measure(flight: bool) -> Vec<(&'static str, u64)> {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return vec![];
    };
    h.set_deposit_cooldown(0);
    if flight {
        h.enable_flight("taker1", 20, FEE_BPS);
    }
    let seed = if flight {
        "owner-cu-flight"
    } else {
        "owner-cu"
    };
    let (keys, open) = h.open_policy(seed, COLLATERAL, h.long_curve(ENTRY));
    let mut out = vec![("create_policy", open.compute_units_consumed)];
    h.quote_around(ENTRY * 0.975, 100.0);
    h.move_price(ENTRY * 0.975);
    out.push((
        "rebalance (step down)",
        expect_ok(h.crank(&keys)).compute_units_consumed,
    ));
    h.quote_around(ENTRY * 1.025, 100.0);
    h.move_price(ENTRY * 1.025);
    out.push((
        "rebalance (step up)",
        expect_ok(h.crank(&keys)).compute_units_consumed,
    ));
    h.move_price(ENTRY * 1.025);
    let close = expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], seed));
    out.push(("close_policy", close.compute_units_consumed));
    for (name, units) in &out {
        eprintln!(
            "compute ({}): {name}: {units}",
            if flight { "flight" } else { "direct" }
        );
        assert!(*units < 700_000, "{name} used {units} units");
    }
    out
}

#[test]
fn every_instruction_fits_one_transaction_with_room_to_spare() {
    let direct = measure(false);
    let routed = measure(true);
    if direct.is_empty() {
        return;
    }
    // Routing through Flight costs more but stays within the same budget.
    assert!(routed[1].1 > direct[1].1);
}
