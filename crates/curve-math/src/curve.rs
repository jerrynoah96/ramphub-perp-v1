//! Curve definition and structural validation.

use crate::error::CurveError;
use crate::types::{BPS_SCALE, MAX_CHECKPOINTS, MAX_MULTIPLIER, MAX_PRICE, MIN_MULTIPLIER, Side};

/// Upper bound for the recovery buffer (20%).
pub const MAX_RECOVERY_BUFFER_BPS: u16 = 2_000;
/// Upper bound for the rebalancing band (50%).
pub const MAX_BAND_BPS: u16 = 5_000;
/// Upper bound for the safety margin (50%).
pub const MAX_SAFETY_MARGIN_BPS: u16 = 5_000;
/// Upper bound for a bps pullback trigger (50%).
pub const MAX_PULLBACK_TRIGGER_BPS: u64 = 5_000;

/// Default recovery buffer: 50 bps.
pub const DEFAULT_RECOVERY_BUFFER_BPS: u16 = 50;
/// Default rebalancing band: 10%.
pub const DEFAULT_BAND_BPS: u16 = 1_000;
/// Default safety margin: 2% of price.
pub const DEFAULT_SAFETY_MARGIN_BPS: u16 = 200;
/// Default pullback trigger: 100 bps below the peak.
pub const DEFAULT_PULLBACK_TRIGGER_BPS: u64 = 100;
/// Default pullback multiplier: 5.00x.
pub const DEFAULT_PULLBACK_MULTIPLIER: u32 = 500;

/// One user checkpoint: when price reaches `price`, `multiplier` applies.
///
/// Whether a checkpoint is a down (adverse) or up (favourable) checkpoint is
/// determined by which side of the entry price it sits on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Checkpoint {
    pub price: u64,
    pub multiplier: u32,
}

/// How far price must pull back from the peak before the pullback cap applies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PullbackTrigger {
    /// Basis points of the peak price.
    Bps(u64),
    /// Absolute distance from the peak in price units.
    Absolute(u64),
}

impl PullbackTrigger {
    /// Encoded kind byte used by on-chain storage (`0` bps, `1` absolute).
    pub const fn kind(self) -> u8 {
        match self {
            Self::Bps(_) => 0,
            Self::Absolute(_) => 1,
        }
    }

    /// Encoded value used by on-chain storage.
    pub const fn value(self) -> u64 {
        match self {
            Self::Bps(v) | Self::Absolute(v) => v,
        }
    }

    /// Decode from the on-chain representation.
    pub const fn from_parts(kind: u8, value: u64) -> Option<Self> {
        match kind {
            0 => Some(Self::Bps(value)),
            1 => Some(Self::Absolute(value)),
            _ => None,
        }
    }
}

/// Pullback protection settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PullbackConfig {
    pub trigger: PullbackTrigger,
    pub multiplier: u32,
}

/// User-supplied curve parameters. Checkpoints may be in any order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CurveParams {
    pub side: Side,
    pub entry_price: u64,
    pub start_multiplier: u32,
    pub stop_price: u64,
    /// `0` means no take-profit.
    pub take_profit_price: u64,
    pub checkpoints: [Checkpoint; MAX_CHECKPOINTS],
    pub checkpoint_count: u8,
    pub recovery_buffer_bps: u16,
    pub band_bps: u16,
    pub safety_margin_bps: u16,
    pub pullback: Option<PullbackConfig>,
}

impl CurveParams {
    /// Build params from a slice of checkpoints.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        side: Side,
        entry_price: u64,
        start_multiplier: u32,
        stop_price: u64,
        take_profit_price: u64,
        checkpoints: &[Checkpoint],
        recovery_buffer_bps: u16,
        band_bps: u16,
        safety_margin_bps: u16,
        pullback: Option<PullbackConfig>,
    ) -> Result<Self, CurveError> {
        if checkpoints.len() > MAX_CHECKPOINTS {
            return Err(CurveError::TooManyCheckpoints);
        }
        let mut stored = [Checkpoint::default(); MAX_CHECKPOINTS];
        stored[..checkpoints.len()].copy_from_slice(checkpoints);
        Ok(Self {
            side,
            entry_price,
            start_multiplier,
            stop_price,
            take_profit_price,
            checkpoints: stored,
            checkpoint_count: checkpoints.len() as u8,
            recovery_buffer_bps,
            band_bps,
            safety_margin_bps,
            pullback,
        })
    }

    /// The active checkpoints.
    pub fn checkpoints(&self) -> &[Checkpoint] {
        &self.checkpoints[..usize::from(self.checkpoint_count).min(MAX_CHECKPOINTS)]
    }
}

/// A structurally valid curve with checkpoints split by side and ordered
/// from the entry price outward.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Curve {
    pub side: Side,
    pub entry_price: u64,
    pub start_multiplier: u32,
    pub stop_price: u64,
    pub take_profit_price: u64,
    /// Down checkpoints (price moving against the position), closest first.
    pub adverse: [Checkpoint; MAX_CHECKPOINTS],
    pub adverse_len: u8,
    /// Up checkpoints (price moving in favour of the position), closest first.
    pub favourable: [Checkpoint; MAX_CHECKPOINTS],
    pub favourable_len: u8,
    pub recovery_buffer_bps: u16,
    pub band_bps: u16,
    pub safety_margin_bps: u16,
    pub pullback: Option<PullbackConfig>,
}

impl Curve {
    /// Validate the structure of `params` and order the checkpoints.
    ///
    /// This checks everything except per-zone liquidation safety, which needs
    /// market risk parameters (see [`crate::safety::validate_safety`]).
    pub fn new(params: &CurveParams) -> Result<Self, CurveError> {
        let side = params.side;
        let entry = params.entry_price;
        if entry == 0 || entry >= MAX_PRICE {
            return Err(CurveError::InvalidEntryPrice);
        }
        check_multiplier(params.start_multiplier, MultiplierRole::Start)?;

        if usize::from(params.checkpoint_count) > MAX_CHECKPOINTS {
            return Err(CurveError::TooManyCheckpoints);
        }

        // Stop must sit strictly on the adverse side of entry.
        let stop = params.stop_price;
        if stop == 0 || stop >= MAX_PRICE || !side.strictly_adverse(stop, entry) {
            return Err(CurveError::StopOnWrongSide);
        }
        let take_profit = params.take_profit_price;
        if take_profit != 0
            && (take_profit >= MAX_PRICE || !side.strictly_adverse(entry, take_profit))
        {
            return Err(CurveError::TakeProfitOnWrongSide);
        }

        if params.recovery_buffer_bps > MAX_RECOVERY_BUFFER_BPS {
            return Err(CurveError::BufferTooLarge);
        }
        if params.band_bps > MAX_BAND_BPS {
            return Err(CurveError::BandTooLarge);
        }
        if params.safety_margin_bps > MAX_SAFETY_MARGIN_BPS {
            return Err(CurveError::SafetyMarginTooLarge);
        }

        let mut adverse = [Checkpoint::default(); MAX_CHECKPOINTS];
        let mut favourable = [Checkpoint::default(); MAX_CHECKPOINTS];
        let mut adverse_len = 0usize;
        let mut favourable_len = 0usize;

        for (index, checkpoint) in params.checkpoints().iter().enumerate() {
            let price = checkpoint.price;
            if price == 0 || price >= MAX_PRICE {
                return Err(CurveError::InvalidCheckpointPrice { index: index as u8 });
            }
            check_multiplier(
                checkpoint.multiplier,
                MultiplierRole::Checkpoint { index: index as u8 },
            )?;
            if price == entry {
                return Err(CurveError::CheckpointAtEntry { index: index as u8 });
            }
            if side.strictly_adverse(price, entry) {
                // Down checkpoint: must stay strictly inside the stop.
                if !side.strictly_adverse(stop, price) {
                    return Err(CurveError::CheckpointBeyondStop { index: index as u8 });
                }
                adverse[adverse_len] = *checkpoint;
                adverse_len += 1;
            } else {
                if take_profit != 0 && !side.strictly_adverse(price, take_profit) {
                    return Err(CurveError::CheckpointBeyondTakeProfit { index: index as u8 });
                }
                favourable[favourable_len] = *checkpoint;
                favourable_len += 1;
            }
        }

        // Order each list from the entry outward (insertion sort, n <= 16).
        sort_outward(side, &mut adverse[..adverse_len], true);
        sort_outward(side, &mut favourable[..favourable_len], false);
        for window in adverse[..adverse_len].windows(2) {
            if window[0].price == window[1].price {
                return Err(CurveError::DuplicateCheckpoint);
            }
        }
        for window in favourable[..favourable_len].windows(2) {
            if window[0].price == window[1].price {
                return Err(CurveError::DuplicateCheckpoint);
            }
        }

        if let Some(pullback) = params.pullback {
            check_multiplier(pullback.multiplier, MultiplierRole::Pullback)?;
            match pullback.trigger {
                PullbackTrigger::Bps(bps) => {
                    if bps == 0 || bps > MAX_PULLBACK_TRIGGER_BPS {
                        return Err(CurveError::InvalidPullbackTrigger);
                    }
                }
                PullbackTrigger::Absolute(distance) => {
                    if distance == 0 || distance >= MAX_PRICE {
                        return Err(CurveError::InvalidPullbackTrigger);
                    }
                }
            }
            if favourable_len == 0 {
                return Err(CurveError::PullbackNeedsUpCheckpoint);
            }
        }

        Ok(Self {
            side,
            entry_price: entry,
            start_multiplier: params.start_multiplier,
            stop_price: stop,
            take_profit_price: take_profit,
            adverse,
            adverse_len: adverse_len as u8,
            favourable,
            favourable_len: favourable_len as u8,
            recovery_buffer_bps: params.recovery_buffer_bps,
            band_bps: params.band_bps,
            safety_margin_bps: params.safety_margin_bps,
            pullback: params.pullback,
        })
    }

    /// Down checkpoints, closest to entry first.
    pub fn adverse(&self) -> &[Checkpoint] {
        &self.adverse[..usize::from(self.adverse_len)]
    }

    /// Up checkpoints, closest to entry first.
    pub fn favourable(&self) -> &[Checkpoint] {
        &self.favourable[..usize::from(self.favourable_len)]
    }

    /// Every multiplier the curve can produce (start, checkpoints, pullback).
    pub fn max_configured_multiplier(&self) -> u32 {
        let mut max = self.start_multiplier;
        for checkpoint in self.adverse().iter().chain(self.favourable()) {
            max = max.max(checkpoint.multiplier);
        }
        if let Some(pullback) = self.pullback {
            max = max.max(pullback.multiplier);
        }
        max
    }

    /// Return the flattened checkpoints (adverse then favourable).
    pub fn to_params(&self) -> CurveParams {
        let mut checkpoints = [Checkpoint::default(); MAX_CHECKPOINTS];
        let mut count = 0usize;
        for checkpoint in self.adverse().iter().chain(self.favourable()) {
            checkpoints[count] = *checkpoint;
            count += 1;
        }
        CurveParams {
            side: self.side,
            entry_price: self.entry_price,
            start_multiplier: self.start_multiplier,
            stop_price: self.stop_price,
            take_profit_price: self.take_profit_price,
            checkpoints,
            checkpoint_count: count as u8,
            recovery_buffer_bps: self.recovery_buffer_bps,
            band_bps: self.band_bps,
            safety_margin_bps: self.safety_margin_bps,
            pullback: self.pullback,
        }
    }
}

/// Which multiplier is being checked, for error reporting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MultiplierRole {
    Start,
    Checkpoint { index: u8 },
    Pullback,
}

fn check_multiplier(multiplier: u32, role: MultiplierRole) -> Result<(), CurveError> {
    if !(MIN_MULTIPLIER..=MAX_MULTIPLIER).contains(&multiplier) {
        return Err(CurveError::InvalidMultiplier { role });
    }
    Ok(())
}

/// Sort checkpoints so the one closest to entry comes first.
fn sort_outward(side: Side, items: &mut [Checkpoint], adverse: bool) {
    // For a long, adverse checkpoints are below entry (closest = highest price)
    // and favourable ones above entry (closest = lowest price). Mirror for a
    // short.
    let descending = matches!((side, adverse), (Side::Long, true) | (Side::Short, false));
    for i in 1..items.len() {
        let mut j = i;
        while j > 0 {
            let out_of_order = if descending {
                items[j - 1].price < items[j].price
            } else {
                items[j - 1].price > items[j].price
            };
            if !out_of_order {
                break;
            }
            items.swap(j - 1, j);
            j -= 1;
        }
    }
}

/// `true` when a basis-point value is within `0..=100%`.
pub const fn is_valid_bps(value: u32) -> bool {
    value <= BPS_SCALE
}
