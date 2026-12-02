//! Phoenix `PlacePositionConditionalOrder`, encoded in place.
//!
//! The typed CPI wrapper in `phoenix-rise` 0.6.12 (checked again against
//! 0.9.0's builder after the upgrade, D-054)
//! (`ix::cpi::phoenix::PlacePositionConditionalOrder`) writes eleven fixed
//! accounts but reports `PLACE_POSITION_CONDITIONAL_ORDER_MIN_ACCOUNT_COUNT`
//! (ten) to the invoke, so the trailing system program is dropped and
//! Phoenix rejects the call (`Failed to load account in loader`, found by
//! `tests/phoenix_integration.rs` against the real binaries; the same order
//! placed with the Rise instruction builder succeeds, see
//! `tests/phoenix_probe.rs`). The program therefore encodes this one
//! instruction itself; unit tests compare every byte with the Rise builder
//! `conditional_order::create_place_position_conditional_order_ix`.

use phoenix_rise::ix::PhoenixInstruction;
use phoenix_rise::ix::conditional_order::TriggerOrderParams;

/// Encoded length with both triggers and a size: discriminant, asset id,
/// two `Option<TriggerOrderParams>`, `Option<u64>` lots and `Option<u8>`
/// percent.
pub const POSITION_CONDITIONAL_MAX_LEN: usize = 8 + 4 + 2 * (1 + 19) + 9 + 2;
/// Fixed accounts before and after the arenas: program, log authority,
/// global configuration, payer, trader, perp asset map | orderbook, spline
/// collection, trader wallet, conditional orders, system program.
pub const POSITION_CONDITIONAL_ACCOUNTS: usize = 11;

fn write(out: &mut [u8], offset: &mut usize, bytes: &[u8]) {
    out[*offset..*offset + bytes.len()].copy_from_slice(bytes);
    *offset += bytes.len();
}

fn write_trigger(out: &mut [u8], offset: &mut usize, trigger: Option<TriggerOrderParams>) {
    match trigger {
        Some(trigger) => {
            write(
                out,
                offset,
                &[
                    1,
                    trigger.trigger_direction() as u8,
                    trigger.trade_side() as u8,
                    trigger.order_kind() as u8,
                ],
            );
            write(out, offset, &trigger.trigger_price().to_le_bytes());
            write(out, offset, &trigger.execution_price().to_le_bytes());
        }
        None => write(out, offset, &[0]),
    }
}

/// Encode a position conditional order sized at `percent` of the position
/// into `out` (at least [`POSITION_CONDITIONAL_MAX_LEN`] bytes); returns the
/// length.
pub fn encode_position_conditional(
    asset_id: u32,
    greater: Option<TriggerOrderParams>,
    less: Option<TriggerOrderParams>,
    percent: u8,
    out: &mut [u8],
) -> usize {
    let mut offset = 0;
    write(
        out,
        &mut offset,
        &PhoenixInstruction::PlacePositionConditionalOrder.discriminant(),
    );
    write(out, &mut offset, &asset_id.to_le_bytes());
    write_trigger(out, &mut offset, greater);
    write_trigger(out, &mut offset, less);
    write(out, &mut offset, &[0]); // size_base_lots: None
    write(out, &mut offset, &[1, percent]); // size_percent: Some(percent)
    offset
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise::ix::conditional_order::{
        PlacePositionConditionalOrderParams, create_place_position_conditional_order_ix,
    };
    use phoenix_rise::ix::types::{Direction, Side, StopLossOrderKind};
    use solana_pubkey::Pubkey;

    fn trigger(direction: Direction, side: Side, price: u64) -> TriggerOrderParams {
        TriggerOrderParams::new(direction, side, StopLossOrderKind::IOC, price, price - 7)
    }

    fn rise(
        asset_id: u32,
        greater: Option<TriggerOrderParams>,
        less: Option<TriggerOrderParams>,
        percent: u8,
    ) -> phoenix_rise::ix::types::Instruction {
        let mut builder = PlacePositionConditionalOrderParams::builder()
            .payer(Pubkey::new_unique())
            .trader_account(Pubkey::new_unique())
            .position_authority(Pubkey::new_unique())
            .perp_asset_map(Pubkey::new_unique())
            .orderbook(Pubkey::new_unique())
            .spline_collection(Pubkey::new_unique())
            .global_trader_index(vec![Pubkey::new_unique(), Pubkey::new_unique()])
            .active_trader_buffer(vec![Pubkey::new_unique()])
            .trader_conditional_orders(Pubkey::new_unique())
            .asset_id(asset_id)
            .size_percent(percent);
        if let Some(greater) = greater {
            builder = builder.greater_trigger_order(greater);
        }
        if let Some(less) = less {
            builder = builder.less_trigger_order(less);
        }
        create_place_position_conditional_order_ix(builder.build().unwrap()).unwrap()
    }

    #[test]
    fn bytes_match_rise() {
        let take_profit = trigger(Direction::GreaterThan, Side::Ask, 16_500);
        let stop = trigger(Direction::LessThan, Side::Ask, 13_950);
        let short_stop = trigger(Direction::GreaterThan, Side::Bid, 16_000);
        for (asset_id, greater, less) in [
            (0, Some(take_profit), Some(stop)),
            (1, None, Some(stop)),
            (73, Some(short_stop), None),
            (u32::MAX, Some(short_stop), Some(stop)),
        ] {
            let mut out = [0u8; POSITION_CONDITIONAL_MAX_LEN];
            let len = encode_position_conditional(asset_id, greater, less, 100, &mut out);
            assert_eq!(
                &out[..len],
                rise(asset_id, greater, less, 100).data.as_slice()
            );
        }
    }

    #[test]
    fn rise_builder_uses_eleven_fixed_accounts() {
        // Two global trader index and one active trader buffer accounts.
        let ix = rise(
            0,
            None,
            Some(trigger(Direction::LessThan, Side::Ask, 100)),
            100,
        );
        assert_eq!(ix.accounts.len(), POSITION_CONDITIONAL_ACCOUNTS + 3);
    }
}
