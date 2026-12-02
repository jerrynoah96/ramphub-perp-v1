//! Limit entries (D-052) and partial closes (D-053) on Phoenix's binaries.
#![cfg(not(feature = "stub-venue"))]

mod phoenix_common;

use phoenix_common::*;
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::StepAction;
use ramphub_perp::state::policy::PolicyStatus;

const ENTRY: f64 = 150.0;
const COLLATERAL: u64 = 100 * USDC;

/// A long waiting to buy at `limit`, its curve anchored there.
fn open_limit(h: &mut PhoenixHarness, seed: &'static str, limit: f64) -> PolicyKeys {
    let (owner, owner_usdc) = h.new_owner(seed, 10 * COLLATERAL);
    let keys = h.policy_keys(owner, seed, owner_usdc, 1);
    h.onboard(&keys, true);
    let mut params = h.create_params(1, COLLATERAL, h.long_curve(limit));
    params.limit_price = h.ticks(limit);
    let meta = expect_ok(h.send(vec![h.create_policy_ix(&keys, &params)], seed));
    assert_eq!(step_events(&meta)[0].action, StepAction::LimitPlaced as u8);
    keys
}

#[test]
fn a_limit_waits_on_phoenix_and_opens_with_its_floor_at_its_price() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let limit = ENTRY * 0.99;
    let keys = open_limit(&mut h, "owner-limit", limit);
    let asset = h.policy(&keys).asset_id;
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Pending));
    assert_eq!(h.child_lots(&keys, asset), 0);
    assert!(
        h.active_conditionals(&keys).is_empty(),
        "no floor before a position"
    );

    // Above the limit: nothing to do.
    h.move_price(ENTRY);
    expect_error(h.crank(&keys), RamphubError::NothingToDo as u32);

    // At the limit with sellers only above it, a limit buy waits: it never
    // pays more than its price.
    h.quote_around(limit, 100.0);
    h.move_price(limit);
    expect_error(h.crank(&keys), RamphubError::OrderNotFilled as u32);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Pending));

    // Sellers at or under the limit: opens and places the floor.
    h.quote_around(limit - 0.02, 100.0);
    h.move_price(limit);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::Open as u8);
    assert!(event.tip_paid > 0);
    assert!(h.child_lots(&keys, asset) > 0);
    assert_eq!(
        h.active_conditionals(&keys).len(),
        1,
        "floor placed with the position"
    );
    let policy = h.policy(&keys);
    assert_eq!(policy.status(), Some(PolicyStatus::Active));
    assert_eq!(policy.entry_price, h.ticks(limit));
}

#[test]
fn a_waiting_limit_cancels_on_phoenix_for_all_the_money_back() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let keys = open_limit(&mut h, "owner-limit-cancel", ENTRY * 0.99);
    let before = h.token_balance(&keys.owner_usdc);
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY);
    expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-limit-cancel"));
    assert_eq!(h.token_balance(&keys.owner_usdc) - before, COLLATERAL);
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Closed));
}

#[test]
fn a_partial_close_on_phoenix_takes_out_its_share_and_keeps_the_floor() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-partial", COLLATERAL, h.long_curve(ENTRY));
    let asset = h.policy(&keys).asset_id;
    let lots = h.child_lots(&keys, asset);
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY);
    let equity_before = h.policy(&keys).last_equity;
    let before = h.token_balance(&keys.owner_usdc);

    let meta = expect_ok(h.send(vec![h.partial_close_ix(&keys, 5_000)], "owner-partial"));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PartialClose as u8);
    let got = h.token_balance(&keys.owner_usdc) - before;
    assert_eq!(got as i64, event.equity, "the receipt says what arrived");
    // About half the money (less the sale's fee and spread).
    assert!(got > (equity_before as u64) * 45 / 100, "got {got}");
    assert!(got <= (equity_before as u64) / 2, "got {got}");
    assert_eq!(h.child_lots(&keys, asset), lots - lots / 2);
    assert_eq!(
        h.active_conditionals(&keys).len(),
        1,
        "floor still on what is left"
    );
    assert_eq!(h.policy(&keys).status(), Some(PolicyStatus::Active));

    // The rest closes as usual: everything is back but fees and the test
    // book's spread (the full-close test allows the same).
    h.move_price(ENTRY);
    expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-partial"));
    let total = h.token_balance(&keys.owner_usdc) - before;
    assert!(total > 90 * USDC && total < COLLATERAL, "total {total}");
}

#[test]
fn a_partial_close_within_phoenix_deposit_cooldown_is_refused_and_sells_nothing() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-partial-cool", COLLATERAL, h.long_curve(ENTRY));
    let asset = h.policy(&keys).asset_id;
    let lots = h.child_lots(&keys, asset);
    h.move_price(ENTRY);
    expect_error(
        h.send(vec![h.partial_close_ix(&keys, 5_000)], "owner-partial-cool"),
        RamphubError::WithdrawalPending as u32,
    );
    assert_eq!(h.child_lots(&keys, asset), lots);
}
