//! Permissionless rebalance behaviour against the simulated venue.
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::{StepAction, StepEvent};
use solana_keypair::Keypair;
use solana_signer::Signer;

const TIP: u64 = 5_000;

fn setup(curve: ramphub_perp::params::CurveSettings) -> (Harness, Owner, PolicyKeys, Keypair) {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = h.open(&owner, &create_params(1, 100 * USDC, curve));
    let crank = h.funded_signer();
    (h, owner, keys, crank)
}

/// Move to `price` in a new slot and rebalance with `crank`.
fn move_and_rebalance(
    h: &mut Harness,
    keys: &PolicyKeys,
    crank: &Keypair,
    price: u64,
) -> StepEvent {
    h.advance_slots(1);
    h.set_price(price);
    let meta = expect_ok(h.rebalance(crank, keys));
    let events = step_events(&meta);
    assert_eq!(events.len(), 1);
    events[0]
}

#[test]
fn random_signer_steps_down_with_reduce_only_order_and_gets_tip() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    let vault_before = h.lamports(&keys.tip_vault);

    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(97.0));
    assert_eq!(event.action, StepAction::StepDown as u8);
    assert_eq!(event.multiplier_before, 1000);
    assert_eq!(event.multiplier_after, 700);
    assert_eq!(event.tip_paid, TIP);
    assert_eq!(h.lamports(&keys.tip_vault), vault_before - TIP);

    // Equity 100 - 1000 lots * $0.03 = $70; 7x at $0.97/lot = 505 lots.
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.effective_multiplier, 700);
    assert_eq!(policy.latched_level, 1);
    assert_eq!(policy.last_equity, (70 * USDC) as i64);
    assert_eq!(policy.position_base_lots, 505);
    assert!(
        event.base_lots_after < event.base_lots_before,
        "reduce-only step down"
    );

    // The native floor was resized in the same instruction.
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 505);
    assert_eq!(trader.floor_size_lots, 505);
    assert_eq!(trader.floor_active, 1);
}

#[test]
fn steps_up_with_an_increase_order() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(103.0));
    assert_eq!(event.action, StepAction::StepUp as u8);
    assert_eq!(event.multiplier_after, 1200);
    // Equity $130 at 12x = $1560 notional at $1.03/lot = 1514 lots.
    assert_eq!(event.base_lots_after, 1514);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.floor_size_lots, 1514);
}

#[test]
fn between_marks_the_position_is_never_resized() {
    // D-051: only the owner's marks change the position. From 100 down to
    // 97.01 no mark fires: leverage climbs from 10x to about 14.3x, yet
    // nothing trades and no tip is paid.
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    let vault = h.lamports(&keys.tip_vault);
    for price in [99.5, 99.0, 98.0, 97.01] {
        h.advance_slots(1);
        h.set_price(ticks(price));
        expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
    }
    assert_eq!(h.stub_trader(&keys.trader).base_lots, 1000);
    assert_eq!(h.lamports(&keys.tip_vault), vault);

    // The mark at 97 fires: one step down to 7x of the equity then.
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(97.0));
    assert_eq!(event.action, StepAction::StepDown as u8);
    assert_eq!(event.multiplier_after, 700);
    assert_eq!(event.tip_paid, TIP);
    // Equity 100 - 1000 lots * $0.03 = $70; 7x at $0.97/lot = 505 lots.
    assert_eq!(event.base_lots_after, 505);

    // Up again inside the same zone: a new high would be recorded, but this
    // is not one, so nothing to do.
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
}

#[test]
fn a_policy_without_marks_is_a_normal_trade() {
    // No checkpoints: opened once, never resized; the stop and take-profit
    // still rest on the venue.
    let mut curve = fixture_curve();
    curve.checkpoints.clear();
    curve.stop_price = ticks(95.0);
    let (mut h, _owner, keys, crank) = setup(curve);
    for price in [96.0, 104.0, 99.0] {
        h.advance_slots(1);
        h.set_price(ticks(price));
        let _ = h.rebalance(&crank, &keys);
        assert_eq!(h.stub_trader(&keys.trader).base_lots, 1000, "at {price}");
    }
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.floor_active, 1);
    assert_eq!(trader.floor_size_lots, 1000);
}

#[test]
fn peak_only_update_succeeds_without_tip() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    let vault = h.lamports(&keys.tip_vault);
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(100.5));
    assert_eq!(event.action, StepAction::PeakUpdate as u8);
    assert_eq!(event.tip_paid, 0);
    assert_eq!(event.base_lots_after, event.base_lots_before);
    assert_eq!(h.lamports(&keys.tip_vault), vault);
    assert_eq!(h.policy(&keys.policy).peak_price, ticks(100.5));
}

#[test]
fn no_op_rebalance_is_rejected_without_tip() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    let vault = h.lamports(&keys.tip_vault);
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
    assert_eq!(h.lamports(&keys.tip_vault), vault);
}

#[test]
fn at_most_one_resize_per_slot() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    expect_ok(h.rebalance(&crank, &keys));
    // Same slot, new price that needs another resize.
    h.set_price(ticks(103.0));
    expect_error(
        h.rebalance(&crank, &keys),
        RamphubError::AlreadyResizedThisSlot as u32,
    );
    h.advance_slots(1);
    h.set_price(ticks(103.0));
    expect_ok(h.rebalance(&crank, &keys));
}

#[test]
fn stale_price_is_rejected() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    h.advance_slots(100);
    let stale_slot = h.slot() - 26;
    let ix = h.set_price_ix(ticks(97.0), Some(stale_slot));
    expect_ok(h.send(&[ix], &[]));
    expect_error(h.rebalance(&crank, &keys), RamphubError::StalePrice as u32);

    let ix = h.set_price_ix(ticks(97.0), Some(h.slot() - 25));
    expect_ok(h.send(&[ix], &[]));
    expect_ok(h.rebalance(&crank, &keys));
}

#[test]
fn pullback_caps_and_releases_on_new_peak() {
    let mut curve = fixture_curve();
    curve.pullback = Some(pullback(1.0, 500));
    let (mut h, _owner, keys, crank) = setup(curve);
    for price in [101.0, 102.0, 103.0, 104.0, 105.0, 106.0, 107.0, 108.0] {
        move_and_rebalance(&mut h, &keys, &crank, ticks(price));
    }
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.armed, 1);
    assert_eq!(policy.effective_multiplier, 1500);

    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(107.0));
    assert_eq!(event.action, StepAction::PullbackCap as u8);
    assert_eq!(event.multiplier_after, 500);
    assert_eq!(h.policy(&keys.policy).pullback_active, 1);

    // Back at the old peak: not a new peak, so the cap holds and, with no
    // mark firing, nothing is resized.
    h.advance_slots(1);
    h.set_price(ticks(108.0));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
    assert_eq!(h.policy(&keys.policy).effective_multiplier, 500);

    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(109.0));
    assert_eq!(event.action, StepAction::PullbackRelease as u8);
    assert_eq!(event.multiplier_after, 1500);
    assert_eq!(h.policy(&keys.policy).pullback_active, 0);
}

#[test]
fn partial_fill_is_recorded_and_floor_matches_position() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    h.set_liquidity(100);
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(97.0));
    // Wanted 1000 -> 505 lots, liquidity allowed 100.
    assert_eq!(event.base_lots_after, 900);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 900);
    assert_eq!(trader.floor_size_lots, 900);
    // The tip is in proportion to the share that filled (REVIEW.md L-2).
    assert_eq!(event.tip_paid, TIP * 100 / 495);
    // The step down is not recorded as done: the multiplier on record stays
    // 10x, so the next call finishes it (REVIEW.md L-3).
    assert_eq!(h.policy(&keys.policy).effective_multiplier, 1000);
    h.set_liquidity(0);
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepDown as u8);
    assert_eq!(event.multiplier_after, 700);
    assert_eq!(h.policy(&keys.policy).effective_multiplier, 700);
    assert_eq!(event.tip_paid, TIP, "the rest filled in full");
    assert_eq!(
        h.stub_trader(&keys.trader).floor_size_lots as i64,
        event.base_lots_after
    );
}

/// REVIEW.md L-3: the rest of a partly filled step down still happens, even
/// when only a little is left. Resizes happen only at marks (D-051), so this
/// works because the mark stays unfinished on record.
#[test]
fn a_partly_filled_step_down_finishes_on_the_next_call() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    // 470 of the 495 lots: 530 left, about 7.3x.
    h.set_liquidity(470);
    let first = move_and_rebalance(&mut h, &keys, &crank, ticks(97.0));
    assert_eq!(first.base_lots_after, 530);
    h.set_liquidity(0);
    let second = move_and_rebalance(&mut h, &keys, &crank, ticks(97.0));
    assert_eq!(second.action, StepAction::StepDown as u8);
    assert!(second.base_lots_after < first.base_lots_after);
    assert_eq!(h.policy(&keys.policy).effective_multiplier, 700);
}

#[test]
fn rebalance_rejects_wrong_venue_accounts() {
    let (mut h, owner, keys, crank) = setup(fixture_curve());
    let other = h.open(&owner, &create_params(2, 100 * USDC, fixture_curve()));
    let mut ix = h.rebalance_ix(&crank.pubkey(), &keys);
    // Point the tail at another policy's trader account.
    let last = ix.accounts.len() - 1;
    ix.accounts[last].pubkey = other.trader;
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    expect_error(
        h.send(&[ix], &[&crank]),
        RamphubError::InvalidVenueAccounts as u32,
    );
}

/// REVIEW.md M-2: a price resting on an up checkpoint steps up once, steps
/// back down once when it slips below, and does not step up again (nor pay a
/// tip) until it passes the buffered threshold `103 * 1.005 = 103.515`.
#[test]
fn a_price_jittering_on_an_up_level_resizes_once_each_way() {
    let mut curve = fixture_curve();
    curve.recovery_buffer_bps = 50;
    let (mut h, _owner, keys, crank) = setup(curve);

    let up = move_and_rebalance(&mut h, &keys, &crank, ticks(103.0));
    assert_eq!(up.action, StepAction::StepUp as u8);
    let down = move_and_rebalance(&mut h, &keys, &crank, ticks(102.99));
    assert_eq!(down.multiplier_after, 1000);

    let vault = h.lamports(&keys.tip_vault);
    for price in [103.0, 102.99, 103.0, 103.5] {
        h.advance_slots(1);
        h.set_price(ticks(price));
        let result = h.rebalance(&crank, &keys);
        if let Ok(meta) = &result {
            // At most a state update (no resize, no tip).
            assert!(
                step_events(meta).iter().all(|e| e.tip_paid == 0),
                "price {price}"
            );
        }
        assert_eq!(
            h.policy(&keys.policy).effective_multiplier,
            1000,
            "price {price}"
        );
    }
    assert_eq!(h.lamports(&keys.tip_vault), vault);

    let back = move_and_rebalance(&mut h, &keys, &crank, ticks(103.52));
    assert_eq!(back.action, StepAction::StepUp as u8);
    assert_eq!(back.multiplier_after, 1200);
}

/// REVIEW.md L-5: at or past the take-profit with the position still open
/// (the native take-profit missed), the next rebalance closes it.
#[test]
fn rebalance_closes_past_the_take_profit_when_it_did_not_fire() {
    let (mut h, _owner, keys, crank) = setup(fixture_curve());
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(110.5));
    assert_eq!(event.action, StepAction::TakeProfitHit as u8);
    assert_eq!(event.base_lots_after, 0);
    assert!(event.tip_paid > 0);
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.position_base_lots, 0);
    assert_eq!(
        policy.status(),
        Some(ramphub_perp::state::policy::PolicyStatus::Closing)
    );
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 0);
    assert_eq!(trader.floor_active, 0, "floor cancelled");
}

#[test]
fn record_only_keeps_the_peak_and_leaves_the_resize_due() {
    // Phoenix refused the step up (REVIEW.md L-4): record-only still saves
    // the peak and arming, trades nothing, pays nothing, and the step up
    // remains due.
    let mut curve = fixture_curve();
    curve.pullback = Some(pullback(1.0, 500));
    let (mut h, _owner, keys, crank) = setup(curve);
    let vault = h.lamports(&keys.tip_vault);
    h.advance_slots(1);
    h.set_price(ticks(103.0));
    let record = h.record_ix(&crank.pubkey(), &keys);
    let events = step_events(&expect_ok(h.send(&[record], &[&crank])));
    assert_eq!(events.len(), 1);
    let event = events[0];
    assert_eq!(event.action, StepAction::PeakUpdate as u8);
    assert_eq!(event.tip_paid, 0);
    assert_eq!(event.multiplier_after, 1000);
    assert_eq!(event.base_lots_after, event.base_lots_before);
    assert_eq!(h.lamports(&keys.tip_vault), vault);
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.peak_price, ticks(103.0));
    assert_eq!(policy.armed, 1);
    assert_eq!(policy.up_level, 1);
    assert_eq!(policy.effective_multiplier, 1000);
    assert_eq!(policy.position_base_lots, 1000);
    assert_eq!(h.stub_trader(&keys.trader).floor_size_lots, 1000);

    // Nothing new to record: refused, so record-only cannot be used to grief.
    let again = h.record_ix(&crank.pubkey(), &keys);
    expect_error(
        h.send(&[again], &[&crank]),
        RamphubError::NothingToDo as u32,
    );

    // The step up is still due, in the same slot.
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepUp as u8);
    assert_eq!(event.multiplier_after, 1200);
    assert_eq!(event.base_lots_after, 1514);
    assert_eq!(event.tip_paid, TIP);
}

/// D-051: nothing trims a position between marks, so a resize far from
/// where its zone was checked is capped. Here the crank only runs again at
/// 125, long after the price left the 7x zone: 10x sized at 125 would be
/// liquidated at 112.5, before the mark at 97 could step it down. It is
/// sized at 4.1x, the highest leverage that survives to 97 with the 2%
/// margin; 10x stays on record.
#[test]
fn a_late_resize_far_from_its_mark_is_capped_to_stay_safe() {
    let mut curve = fixture_curve();
    curve.checkpoints = vec![ramphub_perp::params::CheckpointParam {
        price: ticks(97.0),
        multiplier: 700,
    }];
    curve.take_profit_price = 0;
    let (mut h, _owner, keys, crank) = setup(curve);
    let down = move_and_rebalance(&mut h, &keys, &crank, ticks(97.0));
    assert_eq!(down.base_lots_after, 505);

    // Equity 70 + 505 lots * $0.28 = $211.40; 4.1x at $1.25 a lot = 693 lots
    // (10x would be 1,691).
    let back = move_and_rebalance(&mut h, &keys, &crank, ticks(125.0));
    assert_eq!(back.action, StepAction::StepUp as u8);
    assert_eq!(back.multiplier_after, 1000);
    assert_eq!(back.base_lots_after, 693);
    assert_eq!(h.policy(&keys.policy).effective_multiplier, 1000);
}

/// D-051: a policy without marks is checked as sized at its entry. An edit
/// that raises its leverage after a rally is sized where it lands: 14x is
/// safe from 100 but not from 104 with the stop at 95, so the position is
/// sized at 9.5x there.
#[test]
fn an_edit_raising_leverage_after_a_rally_is_sized_safely() {
    use ramphub_perp::params::UpdateCurveParams;
    use ramphub_perp::venue::VenueParams;
    let mut curve = fixture_curve();
    curve.checkpoints.clear();
    curve.stop_price = ticks(95.0);
    curve.take_profit_price = 0;
    let (mut h, owner, keys, _crank) = setup(curve.clone());
    curve.start_multiplier = 1400;
    let ix = h.update_curve_ix(
        &owner.pubkey(),
        &keys,
        &UpdateCurveParams {
            curve,
            max_slippage_bps: 100,
            tip_lamports: 5_000,
            venue: VenueParams::default(),
        },
    );
    h.advance_slots(1);
    h.set_price(ticks(104.0));
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    // Equity 100 + 1000 lots * $0.04 = $140; 9.5x at $1.04 a lot = 1,278.
    let event = step_events(&meta)[0];
    assert_eq!(event.multiplier_after, 1400);
    assert_eq!(event.base_lots_after, 1278);
}
