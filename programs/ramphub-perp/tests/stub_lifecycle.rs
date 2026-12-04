//! Instruction-level tests against the simulated venue (`stub-venue`).
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use ramphub_perp::events::StepAction;
use ramphub_perp::state::policy::PolicyStatus;
use solana_signer::Signer;

#[test]
fn create_policy_opens_position_with_floor() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let params = create_params(7, 100 * USDC, fixture_curve());
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &params);
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    let keys = PolicyKeys::new(&owner.pubkey(), 7);

    let policy = h.policy(&keys.policy);
    assert_eq!(policy.status(), Some(PolicyStatus::Active));
    assert_eq!(policy.owner, owner.pubkey().to_bytes());
    assert_eq!(policy.entry_price, ticks(100.0));
    assert_eq!(policy.effective_multiplier, 1000);
    // $100 at 10x and $1 per lot = 1000 lots.
    assert_eq!(policy.position_base_lots, 1000);
    assert_eq!(policy.checkpoint_count, 5);

    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 1000);
    assert_eq!(trader.floor_active, 1);
    assert_eq!(trader.floor_size_lots, 1000);
    assert_eq!(trader.stop_price, ticks(90.0));
    assert_eq!(trader.take_profit_price, ticks(110.0));

    assert_eq!(h.token_balance(&owner.usdc), 900 * USDC);
    assert_eq!(h.lamports(&keys.tip_vault), 100_000_000);

    let events = step_events(&meta);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].action, StepAction::Open as u8);
    assert_eq!(events[0].multiplier_after, 1000);
    assert_eq!(events[0].base_lots_after, 1000);
    assert_eq!(events[0].equity, (100 * USDC) as i64);
}

use ramphub_perp::error::{CURVE_ERROR_BASE, RamphubError};
use ramphub_perp::params::{CheckpointParam, CurveSettings, UpdateCurveParams};
use ramphub_perp::venue::VenueParams;

fn open_default(h: &mut Harness) -> (Owner, PolicyKeys) {
    let owner = h.new_owner(1_000 * USDC);
    let keys = h.open(&owner, &create_params(1, 100 * USDC, fixture_curve()));
    (owner, keys)
}

#[test]
fn owner_close_returns_all_collateral_and_tips() {
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    h.advance_slots(1);
    h.set_price(ticks(101.0));
    // Close without any crank having run: +$10 on 1000 lots.
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(h.token_balance(&owner.usdc), 1_010 * USDC);
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.status(), Some(PolicyStatus::Closed));
    assert_eq!(policy.position_base_lots, 0);
    let events = step_events(&meta);
    assert_eq!(events[0].action, StepAction::Close as u8);
    assert_eq!(events[0].equity, (110 * USDC) as i64);
    assert_eq!(h.stub_trader(&keys.trader).floor_active, 0);

    // Tips come back to the owner afterwards.
    let owner_lamports = h.lamports(&owner.pubkey());
    let vault = h.lamports(&keys.tip_vault);
    let ix = h.withdraw_tips_ix(&owner.pubkey(), &keys);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(h.lamports(&keys.tip_vault), 0);
    assert_eq!(h.lamports(&owner.pubkey()), owner_lamports + vault - 5_000);

    // Closing again only collects late collateral; with nothing left it is
    // rejected, and a closed policy cannot be rebalanced.
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::NothingToDo as u32,
    );
    let crank = h.funded_signer();
    expect_error(
        h.rebalance(&crank, &keys),
        RamphubError::PolicyNotActive as u32,
    );
}

#[test]
fn only_the_owner_can_withdraw_and_only_to_their_account() {
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    let attacker = h.new_owner(0);

    // Attacker signs with their own token account.
    let ix = h.close_policy_ix(&attacker.pubkey(), &keys, &attacker.usdc, 100);
    expect_error(
        h.send(&[ix], &[&attacker.keypair]),
        RamphubError::NotOwner as u32,
    );

    // Owner signs but the destination belongs to someone else.
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &attacker.usdc, 100);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::InvalidCollateralAccount as u32,
    );

    // Tips: only the owner, only after closing.
    let ix = h.withdraw_tips_ix(&owner.pubkey(), &keys);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::PolicyNotClosed as u32,
    );
    let ix = h.withdraw_tips_ix(&attacker.pubkey(), &keys);
    expect_error(
        h.send(&[ix], &[&attacker.keypair]),
        RamphubError::NotOwner as u32,
    );

    // Curve edits are owner-only.
    let ix = h.update_curve_ix(
        &attacker.pubkey(),
        &keys,
        &UpdateCurveParams {
            curve: fixture_curve(),
            max_slippage_bps: 100,
            tip_lamports: 0,
            venue: VenueParams::default(),
        },
    );
    expect_error(
        h.send(&[ix], &[&attacker.keypair]),
        RamphubError::NotOwner as u32,
    );
    assert_eq!(h.token_balance(&attacker.usdc), 0);
}

#[test]
fn floor_holds_without_crank_then_owner_withdraws() {
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    // Gap straight through every checkpoint to below the stop.
    h.advance_slots(1);
    h.set_price(ticks(91.5));
    let keeper = h.funded_signer();
    // Phoenix's own executor closes the position; no Ramphub crank ran.
    expect_error(
        h.send(&[h.trigger_ix(&keeper.pubkey(), &keys)], &[&keeper]),
        RamphubError::NothingToDo as u32,
    );
    h.set_price(ticks(90.0));
    expect_ok(h.send(&[h.trigger_ix(&keeper.pubkey(), &keys)], &[&keeper]));
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.base_lots, 0);
    assert_eq!(trader.triggered, 1);

    // A crank later records the floor hit (no tip) and hands over to the owner.
    let crank = h.funded_signer();
    let vault = h.lamports(&keys.tip_vault);
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::FloorHit as u8);
    assert_eq!(event.tip_paid, 0);
    assert_eq!(h.lamports(&keys.tip_vault), vault);
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Closing));

    // 1000 lots lost $10 each... 100 - 1000 * 0.10 = 0: the unprotected outcome.
    // (This test gapped past every checkpoint, the threat-model case.)
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(h.policy(&keys.policy).status(), Some(PolicyStatus::Closed));
}

#[test]
fn take_profit_executes_natively() {
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    h.advance_slots(1);
    h.set_price(ticks(110.0));
    let keeper = h.funded_signer();
    expect_ok(h.send(&[h.trigger_ix(&keeper.pubkey(), &keys)], &[&keeper]));
    let crank = h.funded_signer();
    let meta = expect_ok(h.rebalance(&crank, &keys));
    assert_eq!(
        step_events(&meta)[0].action,
        StepAction::TakeProfitHit as u8
    );
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    // 1000 lots * $0.10 = $100 profit.
    assert_eq!(h.token_balance(&owner.usdc), 1_100 * USDC);
}

#[test]
fn owner_updates_curve_and_rebalances_in_same_instruction() {
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    let mut curve = fixture_curve();
    curve.start_multiplier = 800;
    curve.stop_price = ticks(91.0);
    curve.checkpoints[2] = CheckpointParam {
        price: ticks(93.0),
        multiplier: 300,
    };
    let ix = h.update_curve_ix(
        &owner.pubkey(),
        &keys,
        &UpdateCurveParams {
            curve,
            max_slippage_bps: 150,
            tip_lamports: 7_000,
            venue: VenueParams::default(),
        },
    );
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    let meta = expect_ok(h.send(&[ix], &[&owner.keypair]));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::CurveUpdate as u8);
    assert_eq!(event.multiplier_after, 800);
    assert_eq!(event.base_lots_after, 800);
    let policy = h.policy(&keys.policy);
    assert_eq!(policy.start_multiplier, 800);
    assert_eq!(policy.stop_price, ticks(91.0));
    assert_eq!(policy.tip_lamports, 7_000);
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.stop_price, ticks(91.0));
    assert_eq!(trader.floor_size_lots, 800);
}

#[test]
fn curve_edit_that_only_moves_the_stop_updates_the_floor() {
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    let mut curve = fixture_curve();
    curve.stop_price = ticks(91.0);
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
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    let trader = h.stub_trader(&keys.trader);
    assert_eq!(trader.stop_price, ticks(91.0));
    assert_eq!(trader.floor_size_lots, 1000);
}

#[test]
fn unsafe_and_malformed_curves_are_rejected() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let mut cases: Vec<(CurveSettings, u32)> = Vec::new();

    // 15x in the start zone with default settings (fixture zone 3).
    let mut unsafe_curve = fixture_curve();
    unsafe_curve.start_multiplier = 1500;
    unsafe_curve.recovery_buffer_bps = 50;
    cases.push((unsafe_curve, CURVE_ERROR_BASE + 19));

    // Leverage changes only at the owner's marks (D-051): no band.
    let mut banded = fixture_curve();
    banded.band_bps = 1000;
    cases.push((banded, RamphubError::BandNotSupported as u32));

    // The program's minimum safety margin (D-060), which curve-math alone
    // would accept.
    let mut thin_margin = fixture_curve();
    thin_margin.safety_margin_bps = 99;
    cases.push((thin_margin, RamphubError::SafetyMarginTooLow as u32));

    let mut wrong_stop = fixture_curve();
    wrong_stop.stop_price = ticks(101.0);
    cases.push((wrong_stop, CURVE_ERROR_BASE + 10));

    let mut above_max = fixture_curve();
    above_max.checkpoints[4].multiplier = 2100;
    cases.push((above_max, CURVE_ERROR_BASE + 3));

    let mut no_up = fixture_curve();
    no_up.checkpoints.truncate(3);
    no_up.pullback = Some(pullback(1.0, 500));
    cases.push((no_up, CURVE_ERROR_BASE + 16));

    for (index, (curve, code)) in cases.into_iter().enumerate() {
        let params = create_params(index as u64 + 1, 100 * USDC, curve);
        let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &params);
        expect_error(h.send(&[ix], &[&owner.keypair]), code);
    }
    // Nothing was taken from the owner.
    assert_eq!(h.token_balance(&owner.usdc), 1_000 * USDC);
}

#[test]
fn create_rejects_stale_price_and_entry_bounds() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    h.advance_slots(50);
    let ix = h.set_price_ix(ticks(100.0), Some(h.slot() - 30));
    expect_ok(h.send(&[ix], &[]));
    let ix = h.create_policy_ix(
        &owner.pubkey(),
        &owner.usdc,
        &create_params(1, 100 * USDC, fixture_curve()),
    );
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::StalePrice as u32,
    );

    h.set_price(ticks(100.0));
    let mut params = create_params(1, 100 * USDC, fixture_curve());
    params.max_entry_price = ticks(99.5);
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &params);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::EntryPriceOutOfBounds as u32,
    );
}

#[test]
fn tips_can_be_topped_up_by_anyone_while_live() {
    let mut h = Harness::new(MarketConfig::default());
    let (_owner, keys) = open_default(&mut h);
    let friend = h.funded_signer();
    let before = h.lamports(&keys.tip_vault);
    let ix = h.top_up_tips_ix(&friend.pubkey(), &keys, 2_000_000);
    expect_ok(h.send(&[ix], &[&friend]));
    assert_eq!(h.lamports(&keys.tip_vault), before + 2_000_000);
}

#[test]
fn empty_tip_vault_still_allows_rebalancing() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let mut params = create_params(1, 100 * USDC, fixture_curve());
    params.tip_deposit = 0;
    let keys = h.open(&owner, &params);
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    let crank = h.funded_signer();
    let meta = expect_ok(h.rebalance(&crank, &keys));
    assert_eq!(step_events(&meta)[0].tip_paid, 0);
}

#[test]
fn short_policy_mirrors_the_curve() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let curve = CurveSettings {
        side: 1,
        start_multiplier: 1000,
        stop_price: ticks(110.0),
        take_profit_price: ticks(90.0),
        checkpoints: vec![
            CheckpointParam {
                price: ticks(103.0),
                multiplier: 700,
            },
            CheckpointParam {
                price: ticks(97.0),
                multiplier: 1000,
            },
        ],
        recovery_buffer_bps: 0,
        band_bps: 0,
        safety_margin_bps: 200,
        pullback: None,
    };
    let keys = h.open(&owner, &create_params(1, 100 * USDC, curve));
    assert_eq!(h.policy(&keys.policy).position_base_lots, -1000);
    let crank = h.funded_signer();
    h.advance_slots(1);
    h.set_price(ticks(103.0));
    let meta = expect_ok(h.rebalance(&crank, &keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepDown as u8);
    assert_eq!(event.multiplier_after, 700);
    // Equity 100 - 30 = 70; 7x at $1.03/lot = 475 lots short.
    assert_eq!(event.base_lots_after, -475);
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
    assert_eq!(h.token_balance(&owner.usdc), 970 * USDC);
}

#[test]
fn policy_slippage_is_capped_at_three_percent_and_the_owner_close_at_ten() {
    // A permissionless caller can sandwich its own call up to the policy's
    // slippage, so that is capped tighter than the owner's own close
    // (REVIEW.md L-6).
    use ramphub_perp::instructions::create_policy::{MAX_POLICY_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS};
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let mut params = create_params(1, 100 * USDC, fixture_curve());
    params.max_slippage_bps = MAX_POLICY_SLIPPAGE_BPS + 1;
    let ix = h.create_policy_ix(&owner.pubkey(), &owner.usdc, &params);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::SlippageTooHigh as u32,
    );
    params.max_slippage_bps = MAX_POLICY_SLIPPAGE_BPS;
    let keys = h.open(&owner, &params);

    let edit = |max_slippage_bps| UpdateCurveParams {
        curve: fixture_curve(),
        max_slippage_bps,
        tip_lamports: 5_000,
        venue: VenueParams::default(),
    };
    let ix = h.update_curve_ix(&owner.pubkey(), &keys, &edit(MAX_POLICY_SLIPPAGE_BPS + 1));
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::SlippageTooHigh as u32,
    );
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    let ix = h.update_curve_ix(&owner.pubkey(), &keys, &edit(MAX_POLICY_SLIPPAGE_BPS));
    expect_ok(h.send(&[ix], &[&owner.keypair]));

    // The owner's close still accepts up to 10%.
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, MAX_SLIPPAGE_BPS + 1);
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::SlippageTooHigh as u32,
    );
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, MAX_SLIPPAGE_BPS);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
}

#[test]
fn update_curve_needs_a_writable_owner() {
    // The owner pays for the floor order's account (REVIEW.md I-9).
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    let mut ix = h.update_curve_ix(
        &owner.pubkey(),
        &keys,
        &UpdateCurveParams {
            curve: fixture_curve(),
            max_slippage_bps: 100,
            tip_lamports: 5_000,
            venue: VenueParams::default(),
        },
    );
    ix.accounts[0].is_writable = false;
    // Someone else pays the fee, so the owner stays read-only.
    let payer = h.funded_signer();
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    expect_error(
        h.send(&[ix], &[&payer, &owner.keypair]),
        RamphubError::InvalidAccountData as u32,
    );
}

#[test]
fn a_curve_edit_cannot_add_a_band() {
    // D-051: only the owner's marks change the position.
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    let mut curve = fixture_curve();
    curve.band_bps = 500;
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
    h.set_price(ticks(100.0));
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::BandNotSupported as u32,
    );
}

#[test]
fn a_curve_edit_keeps_the_minimum_safety_margin() {
    // D-060: room for fees, funding and slippage the safety check ignores.
    use ramphub_perp::instructions::create_policy::MIN_SAFETY_MARGIN_BPS;
    let mut h = Harness::new(MarketConfig::default());
    let (owner, keys) = open_default(&mut h);
    let edit = |safety_margin_bps| {
        let mut curve = fixture_curve();
        curve.safety_margin_bps = safety_margin_bps;
        UpdateCurveParams {
            curve,
            max_slippage_bps: 100,
            tip_lamports: 5_000,
            venue: VenueParams::default(),
        }
    };
    h.advance_slots(1);
    h.set_price(ticks(100.0));
    let ix = h.update_curve_ix(&owner.pubkey(), &keys, &edit(MIN_SAFETY_MARGIN_BPS - 1));
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::SafetyMarginTooLow as u32,
    );
    let ix = h.update_curve_ix(&owner.pubkey(), &keys, &edit(MIN_SAFETY_MARGIN_BPS));
    expect_ok(h.send(&[ix], &[&owner.keypair]));
}
