//! Conversions between ticks, base lots and quote lots. Rounding always goes
//! in the safer direction for the owner: smaller targets, tighter limits.

use curve_math::BPS_SCALE;
use pinocchio::program_error::ProgramError;

use crate::error::RamphubError;

/// Absolute notional of `base_lots` at `price_per_lot` quote lots per lot.
pub fn notional(base_lots: i64, price_per_lot: u128) -> u128 {
    (base_lots.unsigned_abs() as u128).saturating_mul(price_per_lot)
}

/// Base lots affordable for `notional`, rounded down.
pub fn lots_for_notional(notional: u128, price_per_lot: u128) -> Result<u64, ProgramError> {
    if price_per_lot == 0 {
        return Err(RamphubError::MathOverflow.into());
    }
    u64::try_from(notional / price_per_lot).map_err(|_| RamphubError::MathOverflow.into())
}

/// `target` base lots, capped at the market's largest position at its
/// maximum leverage (`0` = no limit), so the position never enters a
/// leverage tier the curve was not validated for (REVIEW.md L-7).
pub fn cap_position_lots(target: u64, max_position_lots: u64) -> u64 {
    if max_position_lots == 0 {
        target
    } else {
        target.min(max_position_lots)
    }
}

/// Limit price `max_slippage_bps` away from `mark` against the taker:
/// above the mark for buys (rounded down), below it for sells (rounded up).
pub fn slippage_limit(mark: u64, buy: bool, max_slippage_bps: u16) -> u64 {
    let mark = mark as u128;
    let scale = BPS_SCALE as u128;
    let slippage = max_slippage_bps as u128;
    let value = if buy {
        mark * (scale + slippage) / scale
    } else {
        (mark * scale.saturating_sub(slippage)).div_ceil(scale)
    };
    value.min(u64::MAX as u128) as u64
}

/// Clamp an `i128` equity into `i64` for storage and events.
pub fn equity_i64(equity: i128) -> i64 {
    equity.clamp(i64::MIN as i128, i64::MAX as i128) as i64
}

pub fn notional_u64(notional: u128) -> u64 {
    notional.min(u64::MAX as u128) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slippage_limits_round_toward_the_mark() {
        assert_eq!(slippage_limit(10_000, true, 100), 10_100);
        assert_eq!(slippage_limit(10_000, false, 100), 9_900);
        assert_eq!(slippage_limit(10_001, true, 33), 10_034);
        assert_eq!(slippage_limit(10_001, false, 33), 9_968);
    }

    #[test]
    fn lots_round_down() {
        assert_eq!(lots_for_notional(999, 100).unwrap(), 9);
        assert!(lots_for_notional(1, 0).is_err());
        assert_eq!(cap_position_lots(500, 0), 500);
        assert_eq!(cap_position_lots(500, 400), 400);
        assert_eq!(cap_position_lots(300, 400), 300);
    }
}
