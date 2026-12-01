//! Shared units and small helpers.
//!
//! The crate is unit-agnostic for prices and money: callers pick an integer
//! price unit (Phoenix ticks on-chain, micro-USD in the test vectors) and an
//! integer money unit (quote lots on-chain, micro-USD in the vectors) and use
//! them consistently. Only two scales are fixed:
//!
//! * multipliers are in hundredths of a leverage unit (`1000` = 10.00x),
//! * rates are in basis points (`10_000` = 100%).

/// Multiplier scale: `100` = 1.00x.
pub const MULTIPLIER_SCALE: u32 = 100;
/// Basis-point scale: `10_000` = 100%.
pub const BPS_SCALE: u32 = 10_000;
/// Maximum number of user checkpoints in one curve.
pub const MAX_CHECKPOINTS: usize = 16;
/// Lowest allowed multiplier (1.00x).
pub const MIN_MULTIPLIER: u32 = 100;
/// Highest multiplier the math accepts (100.00x). Market limits are lower.
pub const MAX_MULTIPLIER: u32 = 10_000;
/// Prices must be below 2^48 so every intermediate product fits in `u128`.
pub const MAX_PRICE: u64 = 1 << 48;
/// Granularity of suggested multipliers (0.10x).
pub const SUGGESTION_STEP: u32 = 10;

/// Position direction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Side {
    Long = 0,
    Short = 1,
}

impl Side {
    /// Decode the on-chain byte representation.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Long),
            1 => Some(Self::Short),
            _ => None,
        }
    }

    /// True when `price` is at or beyond `level` in the adverse direction
    /// (at or below for a long, at or above for a short).
    #[inline]
    pub const fn adverse_reached(self, price: u64, level: u64) -> bool {
        match self {
            Self::Long => price <= level,
            Self::Short => price >= level,
        }
    }

    /// True when `price` is at or beyond `level` in the favourable direction.
    #[inline]
    pub const fn favourable_reached(self, price: u64, level: u64) -> bool {
        match self {
            Self::Long => price >= level,
            Self::Short => price <= level,
        }
    }

    /// True when `price` is strictly better for the position than `reference`.
    #[inline]
    pub const fn strictly_better(self, price: u64, reference: u64) -> bool {
        match self {
            Self::Long => price > reference,
            Self::Short => price < reference,
        }
    }

    /// True when `a` lies strictly on the adverse side of `b`.
    #[inline]
    pub const fn strictly_adverse(self, a: u64, b: u64) -> bool {
        match self {
            Self::Long => a < b,
            Self::Short => a > b,
        }
    }
}

/// `ceil(a * b / c)` with checked `u128` arithmetic.
#[inline]
pub(crate) fn mul_div_ceil(a: u128, b: u128, c: u128) -> Option<u128> {
    if c == 0 {
        return None;
    }
    let product = a.checked_mul(b)?;
    Some(product.div_ceil(c))
}

/// `floor(a * b / c)` with checked `u128` arithmetic.
#[inline]
pub(crate) fn mul_div_floor(a: u128, b: u128, c: u128) -> Option<u128> {
    if c == 0 {
        return None;
    }
    Some(a.checked_mul(b)? / c)
}

/// Price at which a buffered step-down releases (the higher multiplier above
/// the checkpoint may return). Rounded away from the checkpoint so release is
/// never earlier than the exact threshold.
pub fn release_threshold(side: Side, checkpoint: u64, buffer_bps: u16) -> u64 {
    let checkpoint = checkpoint as u128;
    let buffer = buffer_bps as u128;
    let scale = BPS_SCALE as u128;
    let value = match side {
        Side::Long => mul_div_ceil(checkpoint, scale + buffer, scale),
        Side::Short => mul_div_floor(checkpoint, scale.saturating_sub(buffer), scale),
    };
    value.map_or(u64::MAX, |v| v.min(u64::MAX as u128) as u64)
}
