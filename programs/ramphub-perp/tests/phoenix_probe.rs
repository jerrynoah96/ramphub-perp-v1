//! Probes of Phoenix behaviour the program relies on, run directly against
//! the real Phoenix binaries on the Rise localnet fixture (no Ramphub Perp
//! CPI involved). Each test records one finding; DECISIONS.md cites them.
#![cfg(not(feature = "stub-venue"))]
#![allow(clippy::result_large_err)]

mod phoenix_common;

use phoenix_common::{PhoenixHarness, conditional_orders_address, expect_ok};
use phoenix_rise::accounts::trader::Trader;
use phoenix_rise::ix::conditional_order::{
    CreateConditionalOrdersAccountParams, PlacePositionConditionalOrderParams, TriggerOrderParams,
    create_create_conditional_orders_account_ix, create_place_position_conditional_order_ix,
};
use phoenix_rise::ix::market_order::{MarketOrderParams, create_place_market_order_ix};
use phoenix_rise::ix::types::{Direction, Side, StopLossOrderKind};
use phoenix_rise_litesvm_test::parse_pubkey;
use solana_pubkey::Pubkey;

/// The fixture's SOL price.
const ENTRY: f64 = 150.0;

struct Taker {
    authority: Pubkey,
    trader: Pubkey,
    conditional_orders: Pubkey,
    asset_id: u32,
}

/// `taker0` buys 100 lots of SOL at market and creates its conditional
/// orders account.
fn long_taker(h: &mut PhoenixHarness) -> Taker {
    let actor = h.ctx.actor("taker0");
    let authority = parse_pubkey(&actor.pubkey).unwrap();
    let trader = parse_pubkey(&actor.trader_account).unwrap();
    let (gti, atb) = h.arenas();
    let addresses = &h.ctx.fixture.addresses;
    let buy = create_place_market_order_ix(
        MarketOrderParams::builder()
            .trader(authority)
            .trader_account(trader)
            .perp_asset_map(parse_pubkey(&addresses.perp_asset_map).unwrap())
            .orderbook(h.orderbook())
            .spline_collection(parse_pubkey(&h.market.spline).unwrap())
            .global_trader_index(gti)
            .active_trader_buffer(atb)
            .side(Side::Bid)
            .num_base_lots(100)
            .build()
            .unwrap(),
    )
    .unwrap();
    let conditional_orders = conditional_orders_address(&trader);
    let create = create_create_conditional_orders_account_ix(
        CreateConditionalOrdersAccountParams::builder()
            .payer(authority)
            .trader_wallet(authority)
            .trader_account(trader)
            .trader_conditional_orders(conditional_orders)
            .capacity(8)
            .build()
            .unwrap(),
    )
    .unwrap();
    expect_ok(h.send(vec![buy.into(), create.into()], "taker-0000"));
    let data = h.ctx.account_data(&trader);
    let positions: Vec<_> = Trader::try_from_account_bytes(&data)
        .unwrap()
        .positions()
        .map(|(id, position)| (id, position.base_lot_position().as_inner()))
        .collect();
    assert_eq!(positions.len(), 1, "one position: {positions:?}");
    assert_eq!(positions[0].1, 100);
    Taker {
        authority,
        trader,
        conditional_orders,
        asset_id: positions[0].0 as u32,
    }
}

struct Probe {
    size_base_lots: Option<u64>,
    size_percent: Option<u8>,
    take_profit: bool,
    /// Pay rent from another signer than the trader authority.
    payer: Option<&'static str>,
}

const PERCENT: Probe = Probe {
    size_base_lots: None,
    size_percent: Some(100),
    take_profit: false,
    payer: None,
};

fn place_position_conditional(
    h: &mut PhoenixHarness,
    taker: &Taker,
    probe: Probe,
) -> phoenix_common::TxResult {
    let (gti, atb) = h.arenas();
    let stop = h.ticks(ENTRY * 0.9);
    let take_profit = h.ticks(ENTRY * 1.1);
    let payer = match probe.payer {
        Some(seed) => h.ctx.add_signer(seed, 10_000_000_000),
        None => taker.authority,
    };
    let mut builder = PlacePositionConditionalOrderParams::builder()
        .payer(payer)
        .trader_account(taker.trader)
        .position_authority(taker.authority)
        .perp_asset_map(parse_pubkey(&h.ctx.fixture.addresses.perp_asset_map).unwrap())
        .orderbook(h.orderbook())
        .spline_collection(parse_pubkey(&h.market.spline).unwrap())
        .global_trader_index(gti)
        .active_trader_buffer(atb)
        .trader_conditional_orders(taker.conditional_orders)
        .asset_id(taker.asset_id)
        .less_trigger_order(TriggerOrderParams::new(
            Direction::LessThan,
            Side::Ask,
            StopLossOrderKind::IOC,
            stop,
            stop * 99 / 100,
        ));
    if probe.take_profit {
        builder = builder.greater_trigger_order(TriggerOrderParams::new(
            Direction::GreaterThan,
            Side::Ask,
            StopLossOrderKind::IOC,
            take_profit,
            take_profit * 99 / 100,
        ));
    }
    if let Some(lots) = probe.size_base_lots {
        builder = builder.size_base_lots(lots);
    }
    if let Some(percent) = probe.size_percent {
        builder = builder.size_percent(percent);
    }
    let ix = create_place_position_conditional_order_ix(builder.build().unwrap()).unwrap();
    // The fixture signs with every signer the instructions name.
    let result = h.send(vec![ix.into()], probe.payer.unwrap_or("taker-0000"));
    if let Err(failed) = &result {
        eprintln!("{:?}\n{}", failed.err, failed.meta.logs.join("\n"));
    }
    result
}

#[test]
fn position_conditional_order_sized_in_lots() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let taker = long_taker(&mut h);
    let probe = Probe {
        size_base_lots: Some(100),
        size_percent: None,
        ..PERCENT
    };
    expect_ok(place_position_conditional(&mut h, &taker, probe));
}

#[test]
fn position_conditional_order_sized_as_a_percentage() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let taker = long_taker(&mut h);
    expect_ok(place_position_conditional(&mut h, &taker, PERCENT));
}

#[test]
fn position_conditional_order_with_stop_and_take_profit() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let taker = long_taker(&mut h);
    let probe = Probe {
        take_profit: true,
        ..PERCENT
    };
    expect_ok(place_position_conditional(&mut h, &taker, probe));
}

#[test]
fn position_conditional_order_paid_by_another_signer() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    let taker = long_taker(&mut h);
    let probe = Probe {
        take_profit: true,
        payer: Some("probe-payer"),
        ..PERCENT
    };
    expect_ok(place_position_conditional(&mut h, &taker, probe));
}

fn capability_flags(h: &PhoenixHarness, trader: &Pubkey) -> u32 {
    let data = h.ctx.account_data(trader);
    let header = phoenix_rise::accounts::trader::TraderHeader::try_from_account_bytes(&data)
        .expect("trader header");
    header.capability_flags().bits()
}

#[test]
fn registration_on_the_fixture_and_on_a_gated_exchange() {
    let Some(mut h) = PhoenixHarness::setup("SOL") else {
        return;
    };
    // The harness gates the exchange like mainnet.
    let (owner, owner_usdc) = h.new_owner("probe-gated", 0);
    let gated = h.policy_keys(owner, "probe-gated", owner_usdc, 1);
    h.register_only(&gated);
    let gated_flags = capability_flags(&h, &gated.parent_trader);
    // CAN_PLACE_LIMIT | CAN_PLACE_MARKET: not ready until onboarded.
    assert_eq!(gated_flags, 0b000110);

    phoenix_common::ungate_exchange(&mut h.ctx);
    let open = h.policy_keys(owner, "probe-gated", owner_usdc, 2);
    h.register_only(&open);
    // The fixture's own (ungated) setting: registered cold, ready to trade.
    assert_eq!(capability_flags(&h, &open.parent_trader), 0b111110);
}
