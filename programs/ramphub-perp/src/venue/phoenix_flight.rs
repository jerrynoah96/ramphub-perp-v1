//! Flight (Phoenix builder program) addresses and instruction encoding.
//!
//! `phoenix-rise` (0.6.12, and still 0.9.0) has no typed CPI wrapper for Flight, and its
//! instruction builders allocate and derive PDAs at run time. The program
//! encodes the two Flight instructions it uses in place instead; unit tests
//! check every byte against the Rise builders
//! (`flight::create_proxy_instruction_ix`, `flight::create_onboard_trader_ix`,
//! `market_order::create_place_market_order_ix`).

use phoenix_rise::ix::{FlightInstruction, PhoenixInstruction};
use pinocchio::pubkey::Pubkey;

use super::OrderRequest;

pub const FLIGHT_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");
/// `[phoenix_program, b"global_state"]` under Flight.
#[cfg(not(feature = "phoenix-beta"))]
pub const FLIGHT_GLOBAL_STATE: Pubkey =
    pinocchio_pubkey::pubkey!("8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5");
#[cfg(feature = "phoenix-beta")]
pub const FLIGHT_GLOBAL_STATE: Pubkey =
    pinocchio_pubkey::pubkey!("BDE6ZJeapXy7rUPrZTJMfz19MKzKkMhymPmftqeZtwn");
/// `[b"trader_onboarding_authority", phoenix_program]` under Flight.
#[cfg(not(feature = "phoenix-beta"))]
pub const FLIGHT_TRADER_ONBOARDING_AUTHORITY: Pubkey =
    pinocchio_pubkey::pubkey!("7hfhMuRvj3nURyVYQU7s4vhYgYpcUuLzpNbcpZMAfyKM");
#[cfg(feature = "phoenix-beta")]
pub const FLIGHT_TRADER_ONBOARDING_AUTHORITY: Pubkey =
    pinocchio_pubkey::pubkey!("HAHPRQQd5CmC9vbYB4W2fddayV71V5oHhUBd72CLyKTf");

/// Encoded Phoenix `PlaceMarketOrder` length with every option present.
pub const MARKET_ORDER_MAX_LEN: usize = 89;
/// Flight `proxy_instruction_with_fee_override` prefix: discriminant and a
/// Borsh `Option<u64>` fee.
pub const PROXY_PREFIX_LEN: usize = 8 + 1 + 8;
/// Accounts Flight's proxy puts before the inner Phoenix accounts.
pub const PROXY_ACCOUNTS: usize = 6;
/// `onboard_trader` data: discriminant, `max_positions: u32`,
/// `trader_preference_bits: u32`.
pub const ONBOARD_TRADER_DATA_LEN: usize = 16;
/// Fixed accounts of Flight `onboard_trader` before the arenas.
pub const ONBOARD_TRADER_ACCOUNTS: usize = 14;

struct Writer<'a> {
    out: &'a mut [u8],
    offset: usize,
}

impl Writer<'_> {
    fn bytes(&mut self, bytes: &[u8]) {
        self.out[self.offset..self.offset + bytes.len()].copy_from_slice(bytes);
        self.offset += bytes.len();
    }

    fn u8(&mut self, value: u8) {
        self.bytes(&[value]);
    }

    fn u64(&mut self, value: u64) {
        self.bytes(&value.to_le_bytes());
    }

    fn option_u64(&mut self, value: Option<u64>) {
        match value {
            Some(value) => {
                self.u8(1);
                self.u64(value);
            }
            None => self.u8(0),
        }
    }
}

/// Encode an immediate-or-cancel `PlaceMarketOrder` for `request` into `out`
/// (at least [`MARKET_ORDER_MAX_LEN`] bytes); returns the length.
///
/// Matches the order the venue places natively: limit price set, no quote
/// size, no minimum fill, `CancelProvide` self-trade behaviour, client order
/// id 0, no expiry, reduce-only flag as requested.
pub fn encode_market_order(request: &OrderRequest, out: &mut [u8]) -> usize {
    let mut writer = Writer { out, offset: 0 };
    writer.bytes(&PhoenixInstruction::PlaceMarketOrder.discriminant());
    writer.u8(2); // order packet kind: immediate-or-cancel
    writer.u8(if request.buy { 0 } else { 1 }); // Side::Bid / Side::Ask
    writer.option_u64(Some(request.limit_price));
    writer.u64(request.base_lots);
    writer.option_u64(None); // num_quote_lots
    writer.u64(0); // min_base_lots_to_fill
    writer.u64(0); // min_quote_lots_to_fill
    writer.u8(1); // SelfTradeBehavior::CancelProvide
    writer.option_u64(None); // match_limit
    writer.bytes(&0u128.to_le_bytes()); // client_order_id
    writer.option_u64(None); // last_valid_slot
    writer.u8(if request.reduce_only { 128 } else { 0 }); // OrderFlags
    writer.u8(0); // cancel_existing
    writer.offset
}

/// Write the `proxy_instruction_with_fee_override` prefix into `out`.
pub fn encode_proxy_prefix(fee_bps: u64, out: &mut [u8]) -> usize {
    let mut writer = Writer { out, offset: 0 };
    writer.bytes(&FlightInstruction::ProxyInstructionWithFeeOverride.discriminant());
    writer.option_u64(Some(fee_bps));
    writer.offset
}

/// Encode Flight `onboard_trader`.
pub fn encode_onboard_trader(
    max_positions: u32,
    trader_preference_bits: u32,
) -> [u8; ONBOARD_TRADER_DATA_LEN] {
    let mut data = [0u8; ONBOARD_TRADER_DATA_LEN];
    data[..8].copy_from_slice(&FlightInstruction::OnboardTrader.discriminant());
    data[8..12].copy_from_slice(&max_positions.to_le_bytes());
    data[12..16].copy_from_slice(&trader_preference_bits.to_le_bytes());
    data
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise::ix::flight::{
        OnboardTraderParams, ProxyInstructionParams, create_onboard_trader_ix,
        create_proxy_instruction_ix, get_flight_global_state_address,
        get_flight_trader_onboarding_authority_address,
    };
    use phoenix_rise::ix::market_order::{MarketOrderParams, create_place_market_order_ix};
    use phoenix_rise::ix::types::{OrderFlags, SelfTradeBehavior, Side};
    use solana_pubkey::Pubkey as SolanaPubkey;

    fn rise_market_order(request: &OrderRequest) -> phoenix_rise::ix::types::Instruction {
        let params = MarketOrderParams::builder()
            .trader(SolanaPubkey::new_unique())
            .trader_account(SolanaPubkey::new_unique())
            .perp_asset_map(SolanaPubkey::new_unique())
            .orderbook(SolanaPubkey::new_unique())
            .spline_collection(SolanaPubkey::new_unique())
            .global_trader_index(vec![SolanaPubkey::new_unique()])
            .active_trader_buffer(vec![SolanaPubkey::new_unique()])
            .side(if request.buy { Side::Bid } else { Side::Ask })
            .price_in_ticks(request.limit_price)
            .num_base_lots(request.base_lots)
            .min_base_lots_to_fill(0)
            .min_quote_lots_to_fill(0)
            .self_trade_behavior(SelfTradeBehavior::CancelProvide)
            .client_order_id(0)
            .order_flags(if request.reduce_only {
                OrderFlags::ReduceOnly
            } else {
                OrderFlags::None
            })
            .cancel_existing(false)
            .build()
            .unwrap();
        create_place_market_order_ix(params).unwrap()
    }

    fn requests() -> [OrderRequest; 3] {
        [
            OrderRequest {
                buy: true,
                base_lots: 1_234,
                limit_price: 151_500,
                reduce_only: false,
            },
            OrderRequest {
                buy: false,
                base_lots: 1,
                limit_price: 1,
                reduce_only: true,
            },
            OrderRequest {
                buy: true,
                base_lots: u64::MAX,
                limit_price: u64::MAX,
                reduce_only: true,
            },
        ]
    }

    #[test]
    fn market_order_bytes_match_rise() {
        for request in requests() {
            let mut out = [0u8; MARKET_ORDER_MAX_LEN];
            let len = encode_market_order(&request, &mut out);
            assert_eq!(
                &out[..len],
                &rise_market_order(&request).data[..],
                "{request:?}"
            );
        }
    }

    #[test]
    fn proxy_prefix_matches_rise() {
        let request = requests()[0];
        let inner = rise_market_order(&request);
        for fee in [0u64, 3, 10] {
            let params = ProxyInstructionParams::builder()
                .builder_authority(SolanaPubkey::new_unique())
                .builder_trader_account(SolanaPubkey::new_unique())
                .trader_wallet(SolanaPubkey::new_unique())
                .inner_instruction(inner.clone())
                .fee_bps_override(fee)
                .build()
                .unwrap();
            let proxy = create_proxy_instruction_ix(params).unwrap();
            let mut data = [0u8; PROXY_PREFIX_LEN + MARKET_ORDER_MAX_LEN];
            let prefix = encode_proxy_prefix(fee, &mut data);
            let len = encode_market_order(&request, &mut data[prefix..]);
            assert_eq!(&data[..prefix + len], &proxy.data[..]);
            // Six Flight accounts, then the inner accounts verbatim.
            assert_eq!(proxy.accounts.len(), PROXY_ACCOUNTS + inner.accounts.len());
            assert_eq!(proxy.accounts[0].pubkey.to_bytes(), FLIGHT_GLOBAL_STATE);
            assert!(proxy.accounts[3].is_writable);
            assert_eq!(proxy.accounts[PROXY_ACCOUNTS..], inner.accounts[..]);
        }
    }

    #[test]
    fn onboard_trader_matches_rise() {
        let params = OnboardTraderParams::builder()
            .builder_authority(SolanaPubkey::new_unique())
            .onboarder_signer(SolanaPubkey::new_unique())
            .payer(SolanaPubkey::new_unique())
            .trader_wallet(SolanaPubkey::new_unique())
            .risk_authority(SolanaPubkey::new_unique())
            .market_authority(SolanaPubkey::new_unique())
            .max_positions(32)
            .trader_preference_bits(0)
            .global_trader_index(vec![SolanaPubkey::new_unique()])
            .active_trader_buffer(vec![SolanaPubkey::new_unique()])
            .build()
            .unwrap();
        let ix = create_onboard_trader_ix(params).unwrap();
        assert_eq!(ix.data, encode_onboard_trader(32, 0));
        assert_eq!(ix.accounts.len(), ONBOARD_TRADER_ACCOUNTS + 2);
        assert_eq!(
            ix.accounts[5].pubkey.to_bytes(),
            FLIGHT_TRADER_ONBOARDING_AUTHORITY
        );
    }

    #[test]
    fn flight_addresses_match_rise() {
        assert_eq!(
            FLIGHT_PROGRAM_ID,
            phoenix_rise::ix::flight::FLIGHT_PROGRAM_ID.to_bytes()
        );
        assert_eq!(
            FLIGHT_GLOBAL_STATE,
            get_flight_global_state_address().unwrap().to_bytes()
        );
        assert_eq!(
            FLIGHT_TRADER_ONBOARDING_AUTHORITY,
            get_flight_trader_onboarding_authority_address()
                .unwrap()
                .to_bytes()
        );
    }
}
