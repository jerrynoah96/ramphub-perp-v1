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
fn band_rebalance_happens_once_when_leverage_leaves_the_band() {
    let mut curve = fixture_curve();
    curve.band_bps = 1_000;
    let (mut h, _owner, keys, crank) = setup(curve);

    // 99.5: equity 95, notional 995, leverage 10.47x: inside the band, no new
    // peak -> nothing to do and no tip.
    h.advance_slots(1);
    h.set_price(ticks(99.5));
    let vault = h.lamports(&keys.tip_vault);
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
    assert_eq!(h.lamports(&keys.tip_vault), vault);

    // 99.0: leverage exactly 11.0x: still inside.
    h.advance_slots(1);
    h.set_price(ticks(99.0));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);

    // 98.9: leverage 11.1x leaves the band -> one band rebalance.
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(98.9));
    assert_eq!(event.action, StepAction::BandRebalance as u8);
    assert_eq!(event.multiplier_after, 1000);
    assert_eq!(event.tip_paid, TIP);

    // Back inside the band afterwards.
    h.advance_slots(1);
    h.set_price(ticks(98.8));
    expect_error(h.rebalance(&crank, &keys), RamphubError::NothingToDo as u32);
}

#[test]
fn peak_only_update_succeeds_without_tip() {
    let mut curve = fixture_curve();
    curve.band_bps = 1_000;
    let (mut h, _owner, keys, crank) = setup(curve);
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

    // Back at the old peak: not a new peak, the cap holds (band 0 rebalance).
    let event = move_and_rebalance(&mut h, &keys, &crank, ticks(108.0));
    assert_eq!(event.multiplier_after, 500);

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
    // 10x, so the next call finishes it whatever the band (REVIEW.md L-3).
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

/// REVIEW.md L-3: the rest of a partly filled step down still happens when
/// what is left sits inside the band (it used to stay there for good).
#[test]
fn a_partly_filled_step_down_finishes_even_inside_the_band() {
    let mut curve = fixture_curve();
    curve.band_bps = 1_000;
    let (mut h, _owner, keys, crank) = setup(curve);
    // 470 of the 495 lots: 530 left, about 7.3x, inside 6.3x to 7.7x.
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
    curve.band_bps = 1_000;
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
