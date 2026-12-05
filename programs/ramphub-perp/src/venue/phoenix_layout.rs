//! Minimal readers for the Phoenix and Ember account fields the program
//! trusts.
//!
//! Every offset below is derived from the `#[repr(C)]` layouts published in
//! `phoenix-rise-accounts` 0.6.12, unchanged in 0.9.0 (`global_config.rs`,
//! `perp_asset_map/{mod,metadata,price}.rs`) and from the Ember state prefix
//! used by the Rise `close-position-and-withdraw` example. Reading a handful
//! of fields in place keeps the on-chain cost and stack use small: the Rise
//! `PerpAssetMap` iterator copies a 1,584-byte entry per market. Unit tests
//! check every reader against the Rise views on a mainnet snapshot.

use phoenix_rise::accounts::discriminants::PhoenixAccount;
use pinocchio::pubkey::Pubkey;

use crate::discriminator::discriminator;
use crate::venue::SPOT_PRICE_SOURCES;

pub const GLOBAL_CONFIG_DISCRIMINATOR: [u8; 8] = PhoenixAccount::GlobalConfiguration.discriminant();
pub const PERP_ASSET_MAP_DISCRIMINATOR: [u8; 8] = PhoenixAccount::PerpAssetMap.discriminant();
/// Ember `StateAccount` (`sha256("account:state_account")[..8]`).
pub const EMBER_STATE_DISCRIMINATOR: [u8; 8] = discriminator(b"account:state_account");

// ---------------------------------------------------------------------------
// Global configuration
// ---------------------------------------------------------------------------

/// `discriminant (8) + account_key (32) + current_authorities (256)`.
const GC_CANONICAL_MINT: usize = 296;
const GC_GLOBAL_VAULT: usize = 328;
const GC_PERP_ASSET_MAP: usize = 360;
const GC_GLOBAL_TRADER_INDEX_HEADER: usize = 392;
const GC_ACTIVE_TRADER_BUFFER_HEADER: usize = 424;
/// After two `u64` fee counters.
const GC_WITHDRAW_QUEUE: usize = 472;
/// After the exchange status, quote decimals, withdrawal margin factor and
/// four bytes of padding.
const GC_DEPOSIT_COOLDOWN: usize = 512;
const GC_MIN_LEN: usize = GC_DEPOSIT_COOLDOWN + 8;

/// The global configuration keys the venue validates against.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GlobalKeys {
    pub canonical_mint: Pubkey,
    pub global_vault: Pubkey,
    pub perp_asset_map: Pubkey,
    pub global_trader_index_header: Pubkey,
    pub active_trader_buffer_header: Pubkey,
    pub withdraw_queue: Pubkey,
    /// Slots after a trader's last deposit before Phoenix lets it withdraw.
    pub deposit_cooldown_slots: u64,
}

fn key_at(data: &[u8], offset: usize) -> Pubkey {
    let mut key = [0u8; 32];
    key.copy_from_slice(&data[offset..offset + 32]);
    key
}

fn u16_at(data: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([data[offset], data[offset + 1]])
}

fn u64_at(data: &[u8], offset: usize) -> u64 {
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[offset..offset + 8]);
    u64::from_le_bytes(bytes)
}

pub fn global_keys(data: &[u8]) -> Option<GlobalKeys> {
    if data.len() < GC_MIN_LEN || data[..8] != GLOBAL_CONFIG_DISCRIMINATOR {
        return None;
    }
    Some(GlobalKeys {
        canonical_mint: key_at(data, GC_CANONICAL_MINT),
        global_vault: key_at(data, GC_GLOBAL_VAULT),
        perp_asset_map: key_at(data, GC_PERP_ASSET_MAP),
        global_trader_index_header: key_at(data, GC_GLOBAL_TRADER_INDEX_HEADER),
        active_trader_buffer_header: key_at(data, GC_ACTIVE_TRADER_BUFFER_HEADER),
        withdraw_queue: key_at(data, GC_WITHDRAW_QUEUE),
        deposit_cooldown_slots: u64_at(data, GC_DEPOSIT_COOLDOWN),
    })
}

// ---------------------------------------------------------------------------
// Perp asset map
// ---------------------------------------------------------------------------

pub const PAM_HEADER_LEN: usize = 48;
pub const PAM_ENTRY_LEN: usize = 1_584;
pub const PAM_MAX_ASSETS: usize = 1_024;
pub const PAM_LEN: usize = PAM_HEADER_LEN + PAM_MAX_ASSETS * PAM_ENTRY_LEN;
/// `metadata_header.slots_used` (u32) in the map header.
const PAM_SLOTS_USED: usize = 32;

// Offsets inside one entry: `symbol [u8; 16]` then the metadata layout.
// `oracle_price` starts the metadata: `price_sequence_number (16)` then
// `mark_price.price: TicksAtSlot { slot, ticks }`.
const ENTRY_MARK_SLOT: usize = 32;
const ENTRY_MARK_TICKS: usize = 40;
// `mark_price.spot_price_component.last_exchange_spot_price`, right after
// the mark: five `TicksAtSlot { slot, ticks }`.
const ENTRY_SPOT_PRICES: usize = 48;
const SPOT_PRICE_LEN: usize = 16;
// `static_market_params` after `oracle_price (888)` and `_padding0 (16)`.
const ENTRY_MARKET_ACCOUNT: usize = 920;
const ENTRY_TICK_SIZE: usize = 952;
const ENTRY_ASSET_ID_LOWER: usize = 960;
const ENTRY_BASE_LOT_DECIMALS: usize = 962;
const ENTRY_ASSET_ID_UPPER: usize = 964;
// `risk_params` after `static_market_params (48)` and `_padding1 (64)`.
pub const ENTRY_TIER0_UPPER_BOUND: usize = 1_032;
pub const ENTRY_TIER0_MAX_LEVERAGE: usize = 1_040;
// After 4 leverage tiers (96), `upnl_risk_factor (8)`,
// `max_liquidation_size (8)` and 4 transfer fee tiers (64).
pub const ENTRY_RISK_FACTOR_0: usize = 1_208;
// `short_map_metadata { index_num: u16, is_tombstoned: u8, .. }`.
const ENTRY_TOMBSTONED: usize = 1_466;
/// Final byte of every slot: `0` perp, `1` spot collateral.
const ENTRY_VARIANT: usize = PAM_ENTRY_LEN - 1;

/// One market's parameters as read from the perp asset map.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PerpMarket {
    pub asset_id: u32,
    pub market_account: Pubkey,
    pub mark_price_ticks: u64,
    pub mark_price_slot: u64,
    /// Quote lots per base lot per tick.
    pub tick_size: u64,
    pub base_lot_decimals: i8,
    /// Integer leverage of the first leverage tier.
    pub tier0_max_leverage: u64,
    /// Largest position (base lots) the first tier covers.
    pub tier0_upper_bound_lots: u64,
    /// Maintenance margin as a share of initial margin (bps).
    pub maintenance_factor_bps: u16,
    /// Latest outside spot price per source, `(slot, ticks)`.
    pub spot_prices: [(u64, u64); SPOT_PRICE_SOURCES],
}

/// Check the account header and return the number of used slots.
pub fn perp_asset_map_slots(data: &[u8]) -> Option<usize> {
    if data.len() < PAM_LEN || data[..8] != PERP_ASSET_MAP_DISCRIMINATOR {
        return None;
    }
    let slots = u32::from_le_bytes([
        data[PAM_SLOTS_USED],
        data[PAM_SLOTS_USED + 1],
        data[PAM_SLOTS_USED + 2],
        data[PAM_SLOTS_USED + 3],
    ]) as usize;
    (slots <= PAM_MAX_ASSETS).then_some(slots)
}

/// Byte offset of the active perp market whose orderbook is `market`.
pub fn find_market(data: &[u8], market: &Pubkey) -> Option<usize> {
    let slots = perp_asset_map_slots(data)?;
    (0..slots)
        .map(|slot| PAM_HEADER_LEN + slot * PAM_ENTRY_LEN)
        .find(|&offset| {
            let entry = &data[offset..offset + PAM_ENTRY_LEN];
            entry[ENTRY_TOMBSTONED] == 0
                && entry[ENTRY_VARIANT] == 0
                && entry[ENTRY_MARKET_ACCOUNT..ENTRY_MARKET_ACCOUNT + 32] == market[..]
        })
}

/// Read the market at `offset` (as returned by [`find_market`]).
pub fn read_market(data: &[u8], offset: usize) -> Option<PerpMarket> {
    let entry = data.get(offset..offset + PAM_ENTRY_LEN)?;
    Some(PerpMarket {
        asset_id: u16_at(entry, ENTRY_ASSET_ID_LOWER) as u32
            | ((u16_at(entry, ENTRY_ASSET_ID_UPPER) as u32) << 16),
        market_account: key_at(entry, ENTRY_MARKET_ACCOUNT),
        mark_price_ticks: u64_at(entry, ENTRY_MARK_TICKS),
        mark_price_slot: u64_at(entry, ENTRY_MARK_SLOT),
        tick_size: u64_at(entry, ENTRY_TICK_SIZE),
        base_lot_decimals: entry[ENTRY_BASE_LOT_DECIMALS] as i8,
        tier0_max_leverage: u64_at(entry, ENTRY_TIER0_MAX_LEVERAGE),
        tier0_upper_bound_lots: u64_at(entry, ENTRY_TIER0_UPPER_BOUND),
        maintenance_factor_bps: u16_at(entry, ENTRY_RISK_FACTOR_0),
        spot_prices: core::array::from_fn(|i| {
            let at = ENTRY_SPOT_PRICES + i * SPOT_PRICE_LEN;
            (u64_at(entry, at), u64_at(entry, at + 8))
        }),
    })
}

// ---------------------------------------------------------------------------
// Ember state
// ---------------------------------------------------------------------------

/// `discriminant (8) + authority (32)`, then the input (USDC) and output
/// (Phoenix canonical) mints and the Phoenix program id.
const EMBER_INPUT_MINT: usize = 40;
const EMBER_OUTPUT_MINT: usize = 72;
const EMBER_PHOENIX_PROGRAM: usize = 104;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EmberMints {
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    pub phoenix_program: Pubkey,
}

pub fn ember_mints(data: &[u8]) -> Option<EmberMints> {
    if data.len() < EMBER_PHOENIX_PROGRAM + 32 || data[..8] != EMBER_STATE_DISCRIMINATOR {
        return None;
    }
    Some(EmberMints {
        input_mint: key_at(data, EMBER_INPUT_MINT),
        output_mint: key_at(data, EMBER_OUTPUT_MINT),
        phoenix_program: key_at(data, EMBER_PHOENIX_PROGRAM),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise::accounts::perp_asset_map::PerpAssetMap;

    const PREFIX: &[u8] = include_bytes!("../../tests/fixtures/mainnet-perp-asset-map.prefix.bin");

    /// The same account after Phoenix's late-2026 upgrade (slot 477694654).
    const PREFIX_477694654: &[u8] =
        include_bytes!("../../tests/fixtures/mainnet-perp-asset-map-477694654.prefix.bin");

    fn padded(prefix: &[u8]) -> Vec<u8> {
        let mut data = prefix.to_vec();
        data.resize(PAM_LEN, 0);
        data
    }

    fn mainnet_map() -> Vec<u8> {
        padded(PREFIX)
    }

    #[test]
    fn perp_asset_map_reader_matches_rise_view() {
        // 45 slots, one tombstone.
        assert_eq!(check_against_rise_view(&mainnet_map(), 45), 44);
        // 117 slots after the upgrade; every live market is checked.
        let checked = check_against_rise_view(&padded(PREFIX_477694654), 117);
        assert!(checked > 44, "{checked}");
    }

    /// Compare every reader with the Rise view on each active perp market;
    /// returns how many were checked.
    fn check_against_rise_view(data: &[u8], slots: usize) -> usize {
        let view = PerpAssetMap::try_from_account_bytes(data).unwrap();
        assert_eq!(perp_asset_map_slots(data), Some(slots));
        let mut checked = 0;
        for entry in view.iter() {
            let entry = entry.unwrap();
            let metadata = entry.metadata;
            let params = metadata.static_market_params();
            let offset = find_market(data, &params.market_account).unwrap();
            let market = read_market(data, offset).unwrap();
            assert_eq!(market.asset_id, params.asset_id());
            assert_eq!(market.market_account, params.market_account);
            assert_eq!(market.tick_size, params.tick_size.as_inner());
            assert_eq!(market.base_lot_decimals, params.base_lot_decimals);
            let mark = metadata.oracle_price().mark_price.price;
            assert_eq!(market.mark_price_ticks, mark.ticks.as_inner());
            assert_eq!(market.mark_price_slot, mark.slot);
            let risk = metadata.risk_params();
            assert_eq!(
                market.tier0_max_leverage,
                risk.leverage_tiers[0].max_leverage.as_inner()
            );
            assert_eq!(
                market.tier0_upper_bound_lots,
                risk.leverage_tiers[0].upper_bound_size.as_inner()
            );
            assert_eq!(market.maintenance_factor_bps, risk.risk_factors[0]);
            let spot = metadata
                .oracle_price()
                .mark_price
                .spot_price_component
                .last_exchange_spot_price;
            for (ours, rise) in market.spot_prices.iter().zip(spot.iter()) {
                assert_eq!(*ours, (rise.slot, rise.ticks.as_inner()));
            }
            checked += 1;
        }
        checked
    }

    #[test]
    fn latest_mainnet_prices_agree_with_their_spot_sources() {
        // On a live snapshot, the mark of every major market sits well
        // inside the divergence bound (D-064).
        use crate::math::{MAX_MARK_DIVERGENCE_BPS, reference_price, within_bps};
        let data = padded(PREFIX_477694654);
        let view = PerpAssetMap::try_from_account_bytes(&data).unwrap();
        for symbol in ["SOL", "BTC", "ETH"] {
            let entry = view.find_by_symbol(symbol).unwrap().unwrap();
            let key = entry.metadata.static_market_params().market_account;
            let market = read_market(&data, find_market(&data, &key).unwrap()).unwrap();
            let reference = reference_price(&market.spot_prices, market.mark_price_slot, 25)
                .unwrap_or_else(|| panic!("{symbol}: no fresh spot price"));
            assert!(
                within_bps(
                    market.mark_price_ticks,
                    reference,
                    MAX_MARK_DIVERGENCE_BPS / 10
                ),
                "{symbol}: mark {} reference {reference}",
                market.mark_price_ticks
            );
        }
    }

    #[test]
    fn mainnet_sol_btc_eth_parameters() {
        let data = mainnet_map();
        let view = PerpAssetMap::try_from_account_bytes(&data).unwrap();
        for (symbol, leverage, decimals) in [("SOL", 15, 2), ("BTC", 20, 4), ("ETH", 20, 3)] {
            let entry = view.find_by_symbol(symbol).unwrap().unwrap();
            let key = entry.metadata.static_market_params().market_account;
            let market = read_market(&data, find_market(&data, &key).unwrap()).unwrap();
            assert_eq!(market.tier0_max_leverage, leverage, "{symbol}");
            assert_eq!(market.base_lot_decimals, decimals, "{symbol}");
            assert_eq!(market.tick_size, 100, "{symbol}");
            assert_eq!(market.maintenance_factor_bps, 5_000, "{symbol}");
        }
    }

    #[test]
    fn unknown_market_and_bad_discriminator_are_rejected() {
        let mut data = mainnet_map();
        assert_eq!(find_market(&data, &[7u8; 32]), None);
        data[0] ^= 1;
        assert_eq!(perp_asset_map_slots(&data), None);
    }

    #[test]
    fn global_config_offsets_match_the_rise_layout() {
        // Build a global configuration buffer with distinct keys at every
        // field the Rise view exposes and compare both readers.
        let mut data = vec![0u8; 1_104];
        data[..8].copy_from_slice(&GLOBAL_CONFIG_DISCRIMINATOR);
        for (i, byte) in data.iter_mut().enumerate().skip(8) {
            *byte = (i % 251) as u8;
        }
        let rise =
            phoenix_rise::accounts::global_config::GlobalConfig::try_from_account_bytes(&data)
                .unwrap();
        let ours = global_keys(&data).unwrap();
        assert_eq!(ours.canonical_mint, rise.canonical_token_mint_key());
        assert_eq!(ours.global_vault, rise.global_vault_key());
        assert_eq!(ours.perp_asset_map, rise.perp_asset_map_key());
        assert_eq!(
            ours.global_trader_index_header,
            rise.global_trader_index_header_key()
        );
        assert_eq!(
            ours.active_trader_buffer_header,
            rise.active_trader_buffer_header_key()
        );
        assert_eq!(ours.withdraw_queue, rise.withdraw_queue_key());
        assert_eq!(
            ours.deposit_cooldown_slots,
            rise.deposit_cooldown_period_in_slots()
        );
    }

    #[test]
    fn mainnet_global_config_matches_the_rise_view() {
        // After Phoenix's late-2026 upgrade.
        let latest = include_bytes!("../../tests/fixtures/mainnet-global-config-477695073.bin");
        let rise =
            phoenix_rise::accounts::global_config::GlobalConfig::try_from_account_bytes(latest)
                .unwrap();
        let ours = global_keys(latest).unwrap();
        assert_eq!(ours.canonical_mint, rise.canonical_token_mint_key());
        assert_eq!(ours.global_vault, rise.global_vault_key());
        assert_eq!(ours.perp_asset_map, rise.perp_asset_map_key());
        assert_eq!(ours.withdraw_queue, rise.withdraw_queue_key());
        assert_eq!(
            ours.deposit_cooldown_slots,
            rise.deposit_cooldown_period_in_slots()
        );

        let data = include_bytes!("../../tests/fixtures/mainnet-global-config.bin");
        let rise =
            phoenix_rise::accounts::global_config::GlobalConfig::try_from_account_bytes(data)
                .unwrap();
        let ours = global_keys(data).unwrap();
        assert_eq!(ours.perp_asset_map, rise.perp_asset_map_key());
        assert_eq!(ours.withdraw_queue, rise.withdraw_queue_key());
        assert_eq!(
            ours.deposit_cooldown_slots,
            rise.deposit_cooldown_period_in_slots()
        );
        // Mainnet had no deposit cooldown at slot 452732337; the Rise
        // localnet fixture uses 150 slots.
        assert_eq!(ours.deposit_cooldown_slots, 0);
    }
}
