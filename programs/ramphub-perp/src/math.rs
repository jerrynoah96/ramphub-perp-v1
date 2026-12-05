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

/// Most a permissionless order may lose to slippage, as a share of the
/// policy's equity (5%). Anyone can choose when to call `rebalance`, so
/// anyone can try to sandwich it, and a bound on price alone lets that loss
/// grow with leverage: 1% of price on a 10x resize is 10% of equity (D-059).
pub const PERMISSIONLESS_SLIPPAGE_EQUITY_BPS: u128 = 500;
/// Lowest bound the equity rule may set, so a large resize can still fill.
pub const MIN_PERMISSIONLESS_SLIPPAGE_BPS: u16 = 10;

/// Slippage bound for an order a permissionless caller triggers: the
/// policy's bound, tightened so that filling `traded_notional` at its worst
/// price costs at most [`PERMISSIONLESS_SLIPPAGE_EQUITY_BPS`] of `equity`
/// (rounded down, never below [`MIN_PERMISSIONLESS_SLIPPAGE_BPS`]).
pub fn permissionless_slippage_bps(policy_bps: u16, equity: i128, traded_notional: u128) -> u16 {
    if traded_notional == 0 {
        return policy_bps;
    }
    let equity = equity.max(0) as u128;
    let allowed = equity.saturating_mul(PERMISSIONLESS_SLIPPAGE_EQUITY_BPS) / traded_notional;
    let allowed = allowed.min(u16::MAX as u128) as u16;
    policy_bps.min(allowed.max(MIN_PERMISSIONLESS_SLIPPAGE_BPS))
}

/// Furthest Phoenix's mark may sit from the outside spot price before a
/// permissionless step refuses to act on it (1%). Phoenix blends its own
/// order book into the mark, clamped near the outside prices; this keeps a
/// pushed book, or a wider clamp in a future Phoenix release, from moving
/// a policy (D-064).
pub const MAX_MARK_DIVERGENCE_BPS: u64 = 100;

/// Median of the outside spot prices no older than `max_age_slots` at
/// `slot` (`(slot, ticks)` pairs; zero ticks are unused sources). With an
/// even count, the mean of the middle two, rounded down. `None` when no
/// source is fresh.
pub fn reference_price<const N: usize>(
    prices: &[(u64, u64); N],
    slot: u64,
    max_age_slots: u64,
) -> Option<u64> {
    let mut fresh = [0u64; N];
    let mut count = 0;
    for &(at, ticks) in prices {
        if ticks != 0 && slot.saturating_sub(at) <= max_age_slots {
            fresh[count] = ticks;
            count += 1;
        }
    }
    let fresh = &mut fresh[..count];
    fresh.sort_unstable();
    match count {
        0 => None,
        n if n % 2 == 1 => Some(fresh[n / 2]),
        n => Some(((fresh[n / 2 - 1] as u128 + fresh[n / 2] as u128) / 2) as u64),
    }
}

/// `mark` lies within `max_bps` of `reference`.
pub fn within_bps(mark: u64, reference: u64, max_bps: u64) -> bool {
    let gap = mark.abs_diff(reference) as u128;
    gap * BPS_SCALE as u128 <= reference as u128 * max_bps as u128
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
    fn permissionless_slippage_scales_with_the_traded_size() {
        // 100 of equity trading 500 of notional (a 5x step): 5% of equity
        // over 5x is 100 bps, so a 100 bps policy keeps its bound.
        assert_eq!(permissionless_slippage_bps(100, 100, 500), 100);
        // Trading 1,000 (10x): at most 50 bps.
        assert_eq!(permissionless_slippage_bps(100, 100, 1_000), 50);
        // Trading 300 (3x): 166 bps allowed, the policy's 100 bps binds.
        assert_eq!(permissionless_slippage_bps(100, 100, 300), 100);
        // Never below the floor, never above the policy.
        assert_eq!(permissionless_slippage_bps(100, 100, 100_000), 10);
        assert_eq!(permissionless_slippage_bps(5, 100, 100_000), 5);
        // No equity left: the floor.
        assert_eq!(permissionless_slippage_bps(100, -50, 1_000), 10);
        // Nothing traded: the policy's bound.
        assert_eq!(permissionless_slippage_bps(100, 100, 0), 100);
    }

    #[test]
    fn reference_price_is_the_median_of_fresh_sources() {
        let at = |slot, ticks| (slot, ticks);
        // Unused sources and stale ones are ignored.
        let prices = [
            at(0, 0),
            at(100, 5_000),
            at(98, 5_010),
            at(60, 9_999),
            at(99, 4_990),
        ];
        assert_eq!(reference_price(&prices, 100, 25), Some(5_000));
        // Two fresh: the mean of the middle two.
        let prices = [at(100, 5_000), at(100, 5_011), at(0, 0), at(0, 0), at(0, 0)];
        assert_eq!(reference_price(&prices, 100, 25), Some(5_005));
        // Nothing fresh.
        let prices = [at(10, 5_000), at(0, 0), at(0, 0), at(0, 0), at(0, 0)];
        assert_eq!(reference_price(&prices, 100, 25), None);
        assert_eq!(reference_price(&[(0, 0); 5], 100, 25), None);
    }

    #[test]
    fn divergence_is_measured_against_the_reference() {
        assert!(within_bps(10_100, 10_000, 100));
        assert!(within_bps(9_900, 10_000, 100));
        assert!(!within_bps(10_101, 10_000, 100));
        assert!(!within_bps(9_899, 10_000, 100));
        assert!(within_bps(u64::MAX, u64::MAX, 0));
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
