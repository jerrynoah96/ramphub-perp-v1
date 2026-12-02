//! Findings of the internal security review (REVIEW.md), shown on the real
//! Phoenix binaries. Each test states the behaviour the program must have.
#![cfg(not(feature = "stub-venue"))]

mod phoenix_common;

use phoenix_common::*;
use phoenix_rise::accounts::trader::TraderHeader;
use ramphub_perp::error::RamphubError;
use solana_instruction::AccountMeta;
use solana_pubkey::Pubkey;

const ENTRY: f64 = 150.0;
const COLLATERAL: u64 = 100 * USDC;

/// Phoenix `register_trader` for `keys.child_trader`, sent and paid by an
/// outsider: the trader authority does not sign registration.
fn squat_child(h: &mut PhoenixHarness, keys: &PolicyKeys, preference_bits: u32) {
    let squatter = h.ctx.add_signer("squatter", 10_000_000_000);
    let mut register = h.fixture_ix_pub("seedTaker0Collateral", "registerTaker0Trader");
    register.accounts[3] = AccountMeta::new(squatter, true);
    register.accounts[4] = AccountMeta::new_readonly(keys.authority, false);
    register.accounts[5] = AccountMeta::new(keys.child_trader, false);
    // [disc 8][max_positions u32][preferences u32][pda index u8][subaccount u8]
    register.data[8..12].copy_from_slice(&1u32.to_le_bytes());
    register.data[12..16].copy_from_slice(&preference_bits.to_le_bytes());
    register.data[17] = 1;
    expect_ok(h.send(vec![register], "squatter"));
}

fn child_header(h: &PhoenixHarness, keys: &PolicyKeys) -> (bool, bool, u32) {
    let data = h.ctx.account_data(&keys.child_trader);
    let header = TraderHeader::try_from_account_bytes(&data).expect("trader header");
    (
        header.is_ready(),
        header.disable_collateral_sweep(),
        header.max_positions(),
    )
}

/// Review finding: anyone can register a policy's isolated child before
/// `create_policy`. On a gated exchange (mainnet) the squatted child is not
/// ready and the program never syncs an existing child.
#[test]
#[ignore = "REVIEW.md H-2: fails until fixed"]
fn squatted_child_on_a_gated_exchange() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (owner, owner_usdc) = h.new_owner("owner-squat", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-squat", owner_usdc, 1);
    h.onboard(&keys, true);
    squat_child(&mut h, &keys, 0);
    let (ready, sweep_disabled, max_positions) = child_header(&h, &keys);
    eprintln!(
        "squatted child: ready={ready} sweep_disabled={sweep_disabled} max_positions={max_positions}"
    );

    let params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY));
    let result = h.send(vec![h.create_policy_ix(&keys, &params)], "owner-squat");
    eprintln!("create_policy after squat: {:?}", custom_error(&result));
    assert!(result.is_ok(), "create_policy must still open the trade");
}

/// Review finding, ungated variant: a squatted child is ready at once and the
/// program accepts it with the squatter's settings (collateral sweeps on).
#[test]
#[ignore = "REVIEW.md H-2: fails until fixed"]
fn squatted_child_on_an_ungated_exchange() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    ungate_exchange(&mut h.ctx);
    let (owner, owner_usdc) = h.new_owner("owner-squat2", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-squat2", owner_usdc, 1);
    h.onboard(&keys, true);
    squat_child(&mut h, &keys, 0);
    let (ready, sweep_disabled, max_positions) = child_header(&h, &keys);
    eprintln!(
        "squatted child: ready={ready} sweep_disabled={sweep_disabled} max_positions={max_positions}"
    );

    let params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY));
    let result = h.send(vec![h.create_policy_ix(&keys, &params)], "owner-squat2");
    eprintln!("create_policy after squat: {:?}", custom_error(&result));
    if result.is_ok() {
        let (_, sweep_disabled, max_positions) = child_header(&h, &keys);
        assert!(
            sweep_disabled && max_positions == 1,
            "the policy's child must be isolated (sweep disabled, one position), got sweep_disabled={sweep_disabled} max_positions={max_positions}"
        );
    }
    let _ = RamphubError::TraderNotReady;
}

/// Review finding: with Flight enabled, every rebalance must go through the
/// configured builder. A config pointing at an unregistered builder (or a
/// Flight outage) stops all protective resizes; only closing still works.
#[test]
#[ignore = "REVIEW.md M-1: fails until fixed"]
fn a_broken_flight_builder_must_not_stop_protective_step_downs() {
    use ramphub_perp::discriminator::instruction;
    use ramphub_perp::params::UpdateConfigParams;
    use solana_instruction::Instruction;
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    h.enable_flight("taker1", 20, 5);
    let (keys, _) = h.open_policy("owner-flight-halt", COLLATERAL, h.long_curve(ENTRY));
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);

    // The admin points Flight at a key that is no registered builder.
    let bogus = (Pubkey::new_unique(), Pubkey::new_unique());
    let ix = Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(h.ctx.signer_pubkey("ramphub-admin"), true),
            AccountMeta::new(config_address(), false),
        ],
        data: ix_data(
            instruction::UPDATE_CONFIG,
            &UpdateConfigParams {
                max_price_age_slots: 25,
                flight_fee_bps: 5,
                flight_enabled: true,
                flight_builder_authority: bogus.0.to_bytes(),
                flight_builder_trader_account: bogus.1.to_bytes(),
                new_policies_paused: false,
            },
        ),
    };
    expect_ok(h.send(vec![ix], "ramphub-admin"));
    h.builder = Some(bogus);

    h.move_price(ENTRY * 0.975);
    let with_flight = h.crank(&keys);
    eprintln!(
        "step down through the configured builder: {:?}",
        custom_error(&with_flight)
    );
    let crank = h.ctx.add_signer("crank", 10_000_000_000);
    let mut native = h.venue_params();
    native.flight = false;
    let without = h.send(
        vec![h.rebalance_ix_with(&crank, &keys, native.clone())],
        "crank",
    );
    eprintln!("step down without Flight: {:?}", custom_error(&without));
    let close = h.send(
        vec![h.close_policy_ix_with(&keys, 200, native)],
        "owner-flight-halt",
    );
    eprintln!("close without Flight: ok={}", close.is_ok());
    assert!(
        with_flight.is_ok() || without.is_ok(),
        "the step down must still happen"
    );
}

/// Review finding: closing requires the market to be an active perp in the
/// perp asset map, so collateral of a policy on a tombstoned market cannot
/// leave even when it holds no position.
#[test]
#[ignore = "REVIEW.md M-3: fails until fixed"]
fn a_tombstoned_market_must_not_lock_the_collateral() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-tomb", COLLATERAL, h.long_curve(ENTRY));
    // Close the position natively (the floor) so nothing is left to trade.
    h.ping_conditionals(&keys);
    h.move_price(ENTRY * 0.92);
    let (index, _) = h.active_conditionals(&keys)[0];
    expect_ok(h.execute_conditional(&keys, index, phoenix_rise::ix::types::Direction::LessThan));
    expect_ok(h.crank(&keys));
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY * 0.92);

    // Phoenix tombstones the market (perp asset map entry byte 1466).
    let map =
        phoenix_rise_litesvm_test::parse_pubkey(&h.ctx.fixture.addresses.perp_asset_map).unwrap();
    let mut account = h.ctx.svm.get_account(&map).unwrap();
    let offset =
        ramphub_perp::venue::phoenix_layout::find_market(&account.data, &h.orderbook().to_bytes())
            .expect("market entry");
    account.data[offset + 1_466] = 1;
    h.ctx.svm.set_account(map, account).unwrap();

    let close = h.send(vec![h.close_policy_ix(&keys, 200)], "owner-tomb");
    eprintln!("close on a tombstoned market: {:?}", custom_error(&close));
    assert!(close.is_ok(), "the owner must be able to withdraw");
}
