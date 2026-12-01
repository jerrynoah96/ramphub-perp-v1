//! Errors returned by curve validation.

use core::fmt;

use crate::curve::MultiplierRole;
use crate::safety::ZoneViolation;

/// Why a curve was rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CurveError {
    InvalidEntryPrice,
    InvalidMultiplier {
        role: MultiplierRole,
    },
    MultiplierAboveMarketMax {
        role: MultiplierRole,
        max: u32,
    },
    TooManyCheckpoints,
    InvalidCheckpointPrice {
        index: u8,
    },
    CheckpointAtEntry {
        index: u8,
    },
    CheckpointBeyondStop {
        index: u8,
    },
    CheckpointBeyondTakeProfit {
        index: u8,
    },
    DuplicateCheckpoint,
    StopOnWrongSide,
    TakeProfitOnWrongSide,
    BufferTooLarge,
    BandTooLarge,
    SafetyMarginTooLarge,
    InvalidPullbackTrigger,
    PullbackNeedsUpCheckpoint,
    InvalidMarketRisk,
    ArithmeticOverflow,
    /// A zone would be liquidated before the next step-down or the stop.
    UnsafeZone(ZoneViolation),
}

impl CurveError {
    /// Stable numeric code shared with the TypeScript mirror and the program.
    pub const fn code(&self) -> u32 {
        match self {
            Self::InvalidEntryPrice => 1,
            Self::InvalidMultiplier { .. } => 2,
            Self::MultiplierAboveMarketMax { .. } => 3,
            Self::TooManyCheckpoints => 4,
            Self::InvalidCheckpointPrice { .. } => 5,
            Self::CheckpointAtEntry { .. } => 6,
            Self::CheckpointBeyondStop { .. } => 7,
            Self::CheckpointBeyondTakeProfit { .. } => 8,
            Self::DuplicateCheckpoint => 9,
            Self::StopOnWrongSide => 10,
            Self::TakeProfitOnWrongSide => 11,
            Self::BufferTooLarge => 12,
            Self::BandTooLarge => 13,
            Self::SafetyMarginTooLarge => 14,
            Self::InvalidPullbackTrigger => 15,
            Self::PullbackNeedsUpCheckpoint => 16,
            Self::InvalidMarketRisk => 17,
            Self::ArithmeticOverflow => 18,
            Self::UnsafeZone(_) => 19,
        }
    }

    /// Stable machine name shared with the TypeScript mirror.
    pub const fn name(&self) -> &'static str {
        match self {
            Self::InvalidEntryPrice => "InvalidEntryPrice",
            Self::InvalidMultiplier { .. } => "InvalidMultiplier",
            Self::MultiplierAboveMarketMax { .. } => "MultiplierAboveMarketMax",
            Self::TooManyCheckpoints => "TooManyCheckpoints",
            Self::InvalidCheckpointPrice { .. } => "InvalidCheckpointPrice",
            Self::CheckpointAtEntry { .. } => "CheckpointAtEntry",
            Self::CheckpointBeyondStop { .. } => "CheckpointBeyondStop",
            Self::CheckpointBeyondTakeProfit { .. } => "CheckpointBeyondTakeProfit",
            Self::DuplicateCheckpoint => "DuplicateCheckpoint",
            Self::StopOnWrongSide => "StopOnWrongSide",
            Self::TakeProfitOnWrongSide => "TakeProfitOnWrongSide",
            Self::BufferTooLarge => "BufferTooLarge",
            Self::BandTooLarge => "BandTooLarge",
            Self::SafetyMarginTooLarge => "SafetyMarginTooLarge",
            Self::InvalidPullbackTrigger => "InvalidPullbackTrigger",
            Self::PullbackNeedsUpCheckpoint => "PullbackNeedsUpCheckpoint",
            Self::InvalidMarketRisk => "InvalidMarketRisk",
            Self::ArithmeticOverflow => "ArithmeticOverflow",
            Self::UnsafeZone(_) => "UnsafeZone",
        }
    }
}

impl fmt::Display for CurveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsafeZone(v) => write!(
                f,
                "zone {} at {}x is unsafe: liquidation price {} is beyond the limit {} \
                 (highest safe multiplier {})",
                v.zone_index,
                v.multiplier,
                v.liquidation_price,
                v.required_bound,
                v.suggested_multiplier
            ),
            other => f.write_str(other.name()),
        }
    }
}

#[cfg(feature = "std")]
impl std::error::Error for CurveError {}
