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

/// Phoenix `register_trader` for the child at `subaccount`, sent and paid by
/// an outsider: the trader authority does not sign registration.
fn squat_child(h: &mut PhoenixHarness, keys: &PolicyKeys, subaccount: u8, preference_bits: u32) {
    let squatter = h.ctx.add_signer("squatter", 10_000_000_000);
    let mut register = h.fixture_ix_pub("seedTaker0Collateral", "registerTaker0Trader");
    register.accounts[3] = AccountMeta::new(squatter, true);
    register.accounts[4] = AccountMeta::new_readonly(keys.authority, false);
    register.accounts[5] = AccountMeta::new(phoenix_trader(&keys.authority, subaccount), false);
    // [disc 8][max_positions u32][preferences u32][pda index u8][subaccount u8];
    // Phoenix requires one position for a subaccount.
    register.data[8..12].copy_from_slice(&1u32.to_le_bytes());
    register.data[12..16].copy_from_slice(&preference_bits.to_le_bytes());
    register.data[17] = subaccount;
    expect_ok(h.send(vec![register], "squatter"));
}

/// `keys` with the child at `subaccount`.
fn with_child(mut keys: PolicyKeys, subaccount: u8) -> PolicyKeys {
    keys.child_trader = phoenix_trader(&keys.authority, subaccount);
    keys.conditional_orders = conditional_orders_address(&keys.child_trader);
    keys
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

#[allow(clippy::result_large_err)]
fn create(h: &mut PhoenixHarness, keys: &PolicyKeys, subaccount: u8) -> TxResult {
    let mut params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY));
    params.child_subaccount = subaccount;
    h.send(vec![h.create_policy_ix(keys, &params)], keys.owner_seed)
}

/// REVIEW.md H-2: an outsider registers the child at the expected index with
/// collateral sweeps on. The program refuses it (on a gated exchange it was
/// not ready; on an ungated one it would not be isolated); the owner opens
/// with another index.
#[test]
fn a_squatted_child_with_sweeps_on_is_refused_and_another_index_opens() {
    for gated in [true, false] {
        let Some(mut h) = PhoenixHarness::setup("SOL") else {
            return;
        };
        if !gated {
            ungate_exchange(&mut h.ctx);
        }
        let (owner, owner_usdc) = h.new_owner("owner-squat", 10 * COLLATERAL);
        let keys = h.policy_keys(owner, "owner-squat", owner_usdc, 1);
        h.onboard(&keys, true);
        squat_child(&mut h, &keys, 1, 0);
        expect_error(
            create(&mut h, &keys, 1),
            RamphubError::ChildTraderUnusable as u32,
        );

        let keys = with_child(keys, 77);
        expect_ok(create(&mut h, &keys, 77));
        assert_eq!(h.policy(&keys).child_trader, keys.child_trader.to_bytes());
        assert_eq!(child_header(&h, &keys), (true, true, 1), "gated: {gated}");
        assert!(h.child_lots(&keys, h.policy(&keys).asset_id) > 0);
    }
}

/// REVIEW.md H-2: a squatter who registers the child exactly as the program
/// would (one position, sweeps off) changes nothing: the program syncs it
/// from the parent and uses it.
#[test]
fn an_isolated_squatted_child_is_synced_and_used() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (owner, owner_usdc) = h.new_owner("owner-squat-ok", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-squat-ok", owner_usdc, 1);
    h.onboard(&keys, true);
    squat_child(&mut h, &keys, 1, 1);
    assert_eq!(
        child_header(&h, &keys),
        (false, true, 1),
        "gated: not ready yet"
    );
    expect_ok(create(&mut h, &keys, 1));
    assert_eq!(child_header(&h, &keys), (true, true, 1));
    assert!(h.child_lots(&keys, h.policy(&keys).asset_id) > 0);
}

/// REVIEW.md H-2: the child's conditional-orders account can be created by
/// anyone too; one too small to hold the floor is refused.
#[test]
fn a_squatted_conditional_orders_account_too_small_for_the_floor_is_refused() {
    use phoenix_rise::ix::conditional_order::{
        CreateConditionalOrdersAccountParams, create_create_conditional_orders_account_ix,
    };
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (owner, owner_usdc) = h.new_owner("owner-squat-co", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-squat-co", owner_usdc, 1);
    h.onboard(&keys, true);
    squat_child(&mut h, &keys, 1, 1);
    let squatter = h.ctx.signer_pubkey("squatter");
    let ix = create_create_conditional_orders_account_ix(
        CreateConditionalOrdersAccountParams::builder()
            .payer(squatter)
            .trader_wallet(keys.authority)
            .trader_account(keys.child_trader)
            .trader_conditional_orders(keys.conditional_orders)
            .capacity(1)
            .build()
            .unwrap(),
    )
    .unwrap();
    expect_ok(h.send(vec![ix.into()], "squatter"));
    expect_error(
        create(&mut h, &keys, 1),
        RamphubError::ChildTraderUnusable as u32,
    );
}

/// REVIEW.md M-1: with Flight enabled, a config naming an unregistered
/// builder (or a Flight outage) must not stop orders that reduce risk: they
/// go straight to Phoenix. Orders that add risk still require Flight.
#[test]
fn a_broken_flight_builder_never_stops_a_step_down() {
    use ramphub_perp::discriminator::instruction;
    use ramphub_perp::events::StepAction;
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
    let crank = h.ctx.add_signer("crank", 10_000_000_000);
    let mut native = h.venue_params();
    native.flight = false;

    // Through the bogus builder the accounts are refused...
    h.move_price(ENTRY * 0.975);
    expect_error(h.crank(&keys), RamphubError::InvalidVenueAccounts as u32);
    // ...but the step down goes straight to Phoenix.
    let meta = expect_ok(h.send(
        vec![h.rebalance_ix_with(&crank, &keys, native.clone())],
        "crank",
    ));
    assert_eq!(step_events(&meta)[0].action, StepAction::StepDown as u8);

    // A step up adds risk: without Flight it is refused.
    h.move_price(ENTRY * 1.025);
    expect_error(
        h.send(
            vec![h.rebalance_ix_with(&crank, &keys, native.clone())],
            "crank",
        ),
        RamphubError::FlightRequired as u32,
    );

    // REVIEW.md L-4: the refused step up must not lose the new peak. A
    // record-only call saves it without trading or a tip, and keeps 7x on
    // record so the step up stays due.
    let before = h.policy(&keys);
    let lots = h.child_lots(&keys, before.asset_id);
    let meta = expect_ok(h.send(vec![h.record_ix_with(&crank, &keys, native)], "crank"));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::PeakUpdate as u8);
    assert_eq!(event.tip_paid, 0);
    let after = h.policy(&keys);
    assert_eq!(after.peak_price, event.price);
    assert!(after.peak_price > before.peak_price);
    assert_eq!((after.latched_level, after.up_level), (0, 1));
    assert_eq!(after.effective_multiplier, 700);
    assert_eq!(h.child_lots(&keys, before.asset_id), lots);
}

/// REVIEW.md M-1: the staleness limit cannot be set below Phoenix's own
/// window (25 slots).
#[test]
fn the_staleness_limit_cannot_go_below_phoenix_window() {
    use ramphub_perp::discriminator::instruction;
    use ramphub_perp::params::UpdateConfigParams;
    use solana_instruction::Instruction;
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let update = |slots: u64| Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(h.ctx.signer_pubkey("ramphub-admin"), true),
            AccountMeta::new(config_address(), false),
        ],
        data: ix_data(
            instruction::UPDATE_CONFIG,
            &UpdateConfigParams {
                max_price_age_slots: slots,
                flight_fee_bps: 0,
                flight_enabled: false,
                flight_builder_authority: [0; 32],
                flight_builder_trader_account: [0; 32],
                new_policies_paused: false,
            },
        ),
    };
    let (low, ok) = (update(24), update(25));
    assert!(h.send(vec![low], "ramphub-admin").is_err());
    expect_ok(h.send(vec![ok], "ramphub-admin"));
}

/// Tombstone the policy's market in the perp asset map, as Phoenix does
/// after closing a market and settling its positions.
fn tombstone(h: &mut PhoenixHarness) {
    let map =
        phoenix_rise_litesvm_test::parse_pubkey(&h.ctx.fixture.addresses.perp_asset_map).unwrap();
    let mut account = h.ctx.svm.get_account(&map).unwrap();
    let offset =
        ramphub_perp::venue::phoenix_layout::find_market(&account.data, &h.orderbook().to_bytes())
            .expect("market entry");
    account.data[offset + 1_466] = 1;
    h.ctx.svm.set_account(map, account).unwrap();
}

/// REVIEW.md M-3: when Phoenix has closed and tombstoned the market and the
/// policy holds no position, the owner still gets the collateral back.
#[test]
fn a_tombstoned_market_does_not_lock_the_collateral() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-tomb", COLLATERAL, h.long_curve(ENTRY));
    // The position is closed first (here by its native floor).
    h.ping_conditionals(&keys);
    h.move_price(ENTRY * 0.92);
    let (index, _) = h.active_conditionals(&keys)[0];
    expect_ok(h.execute_conditional(&keys, index, phoenix_rise::ix::types::Direction::LessThan));
    expect_ok(h.crank(&keys));
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY * 0.92);
    tombstone(&mut h);

    // Trading on the closed market is refused.
    expect_error(h.crank(&keys), RamphubError::InvalidVenueAccounts as u32);
    let meta = expect_ok(h.send(vec![h.close_policy_ix(&keys, 200)], "owner-tomb"));
    let returned = h.token_balance(&keys.owner_usdc) - 9 * COLLATERAL;
    assert!(returned > 0, "collateral returned");
    let event = step_events(&meta)[0];
    assert_eq!(event.equity as u64, returned);
    assert_eq!(
        h.policy(&keys).status(),
        Some(ramphub_perp::state::policy::PolicyStatus::Closed)
    );
    assert_eq!(h.token_balance(&keys.authority_usdc), 0);
    assert_eq!(h.token_balance(&keys.authority_phoenix), 0);
}

/// REVIEW.md M-3: with a position still open on the closed market, closing
/// waits for Phoenix to settle it; nothing leaves.
#[test]
fn a_tombstoned_market_with_an_open_position_waits_for_settlement() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-tomb-open", COLLATERAL, h.long_curve(ENTRY));
    h.advance_slots(DEPOSIT_COOLDOWN_SLOTS);
    h.move_price(ENTRY);
    tombstone(&mut h);
    expect_error(
        h.send(vec![h.close_policy_ix(&keys, 200)], "owner-tomb-open"),
        RamphubError::PositionStillOpen as u32,
    );
    assert_eq!(h.token_balance(&keys.owner_usdc), 9 * COLLATERAL);
}

/// The child's subaccount must be 1 to 100 (Rise's encoder limit).
#[test]
fn the_child_subaccount_must_be_one_to_one_hundred() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (owner, owner_usdc) = h.new_owner("owner-index", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-index", owner_usdc, 1);
    h.onboard(&keys, true);
    for index in [0u8, 101, 255] {
        expect_error(
            create(&mut h, &with_child(keys, index), index),
            RamphubError::InvalidInstruction as u32,
        );
    }
    expect_ok(create(&mut h, &with_child(keys, 100), 100));
}

/// REVIEW.md M-4: the native stop executes no further than where the
/// position would be liquidated anyway, not 50% past its trigger, so it
/// cannot be sandwiched down to the wide gap bound.
#[test]
fn the_native_stop_executes_no_further_than_liquidation() {
    use curve_math::MarketRisk;
    use curve_math::safety::stop_execution_bound;
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let curve = h.long_curve(ENTRY);
    let (keys, _) = h.open_policy("owner-stop-bound", COLLATERAL, curve.clone());
    let policy = h.policy(&keys);
    let bound = stop_execution_bound(
        &policy.curve().unwrap(),
        &MarketRisk {
            max_multiplier: policy.max_multiplier,
            maintenance_factor_bps: policy.maintenance_factor_bps,
        },
        ramphub_perp::venue::FLOOR_SLIPPAGE_BPS,
    )
    .unwrap();
    let (_, order) = h.active_conditionals(&keys)[0];
    let stop = order.less_trigger_order();
    assert_eq!(stop.trigger_price().as_inner(), curve.stop_price);
    assert_eq!(stop.execution_price().as_inner(), bound);
    assert!(
        bound > curve.stop_price / 2,
        "tighter than the 50% gap bound"
    );
    eprintln!(
        "stop {} executes down to {} ({:.1}% below)",
        curve.stop_price,
        bound,
        100.0 * (1.0 - bound as f64 / curve.stop_price as f64)
    );

    // Past the stop with bids only below the bound: the stop does not dump
    // the position there.
    h.ping_conditionals(&keys);
    h.move_price(ENTRY * 0.92);
    let usd_per_tick = ENTRY / h.ticks(ENTRY) as f64;
    let below = bound as f64 * usd_per_tick * 0.99;
    h.place_maker_bids(&[(below, 50.0)]);
    let (index, _) = h.active_conditionals(&keys)[0];
    let result = h.execute_conditional(&keys, index, phoenix_rise::ix::types::Direction::LessThan);
    let lots = h.child_lots(&keys, policy.asset_id);
    assert!(
        result.is_err() || lots == policy.position_base_lots,
        "no fill beyond the bound"
    );
}

/// REVIEW.md L-5: past the take-profit with the position still open (the
/// native take-profit missed), the next rebalance takes the profit itself.
#[test]
fn rebalance_takes_profit_past_the_take_profit_when_it_did_not_fire() {
    use ramphub_perp::events::StepAction;
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-tp", COLLATERAL, h.long_curve(ENTRY));
    let asset = h.policy(&keys).asset_id;
    let price = ENTRY * 1.11;
    h.quote_around(price, 100.0);
    h.move_price(price);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::TakeProfitHit as u8);
    assert_eq!(event.base_lots_after, 0);
    assert!(event.tip_paid > 0);
    assert_eq!(h.child_lots(&keys, asset), 0);
    assert!(h.active_conditionals(&keys).is_empty(), "floor cancelled");
    assert_eq!(
        h.policy(&keys).status(),
        Some(ramphub_perp::state::policy::PolicyStatus::Closing)
    );
}

/// Set the first leverage tier's size limit of the policy's market, as
/// Phoenix's risk admin can.
fn set_tier0_limit(h: &mut PhoenixHarness, lots: u64) {
    use ramphub_perp::venue::phoenix_layout::{ENTRY_TIER0_UPPER_BOUND, find_market};
    let map =
        phoenix_rise_litesvm_test::parse_pubkey(&h.ctx.fixture.addresses.perp_asset_map).unwrap();
    let mut account = h.ctx.svm.get_account(&map).unwrap();
    let offset = find_market(&account.data, &h.orderbook().to_bytes()).expect("market entry");
    let at = offset + ENTRY_TIER0_UPPER_BOUND;
    account.data[at..at + 8].copy_from_slice(&lots.to_le_bytes());
    h.ctx.svm.set_account(map, account).unwrap();
}

/// REVIEW.md L-7: a position never grows past the market's first leverage
/// tier (on mainnet every later tier is 1x). A step up that would is capped
/// at the tier's limit, Phoenix accepts it, and the floor still covers it.
#[test]
fn a_step_up_stops_at_the_first_leverage_tier() {
    use ramphub_perp::events::StepAction;
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-tier", COLLATERAL, h.long_curve(ENTRY));
    let asset = h.policy(&keys).asset_id;
    let opened = h.child_lots(&keys, asset);
    let limit = (opened as u64) * 105 / 100;
    set_tier0_limit(&mut h, limit);

    // 8.5x at +2.5% would be about 25% larger than the opening size.
    h.move_price(ENTRY * 1.025);
    let meta = expect_ok(h.crank(&keys));
    let event = step_events(&meta)[0];
    assert_eq!(event.action, StepAction::StepUp as u8);
    assert_eq!(h.child_lots(&keys, asset), limit as i64);
    assert_eq!(h.policy(&keys).position_base_lots, limit as i64);
    assert_eq!(h.active_conditionals(&keys).len(), 1, "floor in place");

    // Nothing more to do there, so no tip can be farmed from it.
    h.move_price(ENTRY * 1.025);
    expect_error(h.crank(&keys), RamphubError::NothingToDo as u32);
}

/// REVIEW.md I-1: a caller who passes an empty account in place of the
/// child's conditional orders cannot skip cancelling the floor when the
/// position is closed.
#[test]
fn an_empty_conditional_orders_substitute_is_refused() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-co-swap", COLLATERAL, h.long_curve(ENTRY));
    let price = ENTRY * 1.11;
    h.quote_around(price, 100.0);
    h.move_price(price);
    let mut swapped = keys;
    swapped.conditional_orders = Pubkey::new_unique();
    expect_error(h.crank(&swapped), RamphubError::InvalidVenueAccounts as u32);
    // With the real account the close goes through and the floor is gone.
    expect_ok(h.crank(&keys));
    assert!(h.active_conditionals(&keys).is_empty(), "floor cancelled");
}

/// Phoenix's 2026 upgrade copies the parent's preferences onto an isolated
/// child when it is synced, which dropped `disable_collateral_sweep`. The
/// program now sets it explicitly with `update_trader_preference_bits`, for
/// a market trade and for a limit entry whose money waits in the child.
#[test]
fn a_new_trades_child_keeps_sweeps_disabled() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let (keys, _) = h.open_policy("owner-no-sweep", COLLATERAL, h.long_curve(ENTRY));
    assert_eq!(child_header(&h, &keys), (true, true, 1));

    let (owner, owner_usdc) = h.new_owner("owner-no-sweep-limit", 10 * COLLATERAL);
    let keys = h.policy_keys(owner, "owner-no-sweep-limit", owner_usdc, 1);
    h.onboard(&keys, true);
    let mut params = h.create_params(1, COLLATERAL, h.long_curve(ENTRY * 0.99));
    params.limit_price = h.ticks(ENTRY * 0.99);
    expect_ok(h.send(
        vec![h.create_policy_ix(&keys, &params)],
        "owner-no-sweep-limit",
    ));
    assert_eq!(child_header(&h, &keys), (true, true, 1));
}
