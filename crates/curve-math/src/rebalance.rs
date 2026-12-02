//! When to resize.
//!
//! Two rules:
//!
//! * [`ResizeRule::Marks`] (what the program does, D-051): resize only when
//!   the effective multiplier changed, that is when one of the owner's marks
//!   (a checkpoint, the recovery buffer or the pullback rule) fired. Between
//!   marks the position size stays as it is and its leverage floats.
//! * [`ResizeRule::Band`] (the brief's model, kept for its fixtures): also
//!   resize when the actual leverage left
//!   `[target * (1 - band), target * (1 + band)]`.
//!
//! Either way the adjustment must be at least the market's minimum order size.

use crate::types::{BPS_SCALE, MULTIPLIER_SCALE};

/// Which drift, if any, triggers a resize.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResizeRule {
    /// Only the owner's marks change the position (D-051).
    Marks,
    /// Marks, and leverage drifting outside the band.
    Band,
}

/// Why a resize is required.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResizeReason {
    /// A checkpoint, the recovery buffer or the pullback rule changed the
    /// effective multiplier.
    MultiplierChanged,
    /// Leverage drifted outside the rebalancing band.
    BandExceeded,
}

/// A resize to perform.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResizePlan {
    /// Target position notional (money units).
    pub target_notional: u128,
    pub reason: ResizeReason,
}

/// Inputs for [`plan_resize`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResizeInputs {
    /// Multiplier the position was last sized for.
    pub previous_multiplier: u32,
    /// Multiplier from the latest evaluation.
    pub multiplier: u32,
    /// Collateral plus unrealized PnL (money units).
    pub equity: i128,
    /// Current absolute position notional at the evaluation price.
    pub current_notional: u128,
    /// Rebalancing band in bps.
    pub band_bps: u16,
    /// Smallest adjustment worth placing (one base lot at the current price).
    pub min_order_notional: u128,
}

/// Target notional for an equity and multiplier, rounded down (smaller
/// position is the safer direction).
pub fn target_notional(equity: i128, multiplier: u32) -> u128 {
    if equity <= 0 {
        return 0;
    }
    (equity as u128).saturating_mul(multiplier as u128) / MULTIPLIER_SCALE as u128
}

/// True when `current_notional / equity` is inside the band around
/// `multiplier`. Exact integer comparison, inclusive bounds.
pub fn within_band(equity: i128, current_notional: u128, multiplier: u32, band_bps: u16) -> bool {
    if equity <= 0 {
        return false;
    }
    let equity = equity as u128;
    let scale = MULTIPLIER_SCALE as u128 * BPS_SCALE as u128;
    let leverage_scaled = current_notional.saturating_mul(scale);
    let target = equity.saturating_mul(multiplier as u128);
    let band = band_bps as u128;
    let lower = target.saturating_mul((BPS_SCALE as u128).saturating_sub(band));
    let upper = target.saturating_mul(BPS_SCALE as u128 + band);
    leverage_scaled >= lower && leverage_scaled <= upper
}

/// Decide whether to resize under `rule`.
pub fn plan(rule: ResizeRule, inputs: &ResizeInputs) -> Option<ResizePlan> {
    match rule {
        ResizeRule::Marks => plan_resize_at_marks(inputs),
        ResizeRule::Band => plan_resize(inputs),
    }
}

/// Resize only when the multiplier changed: a mark fired. The band is
/// ignored, so between marks the position is never touched.
pub fn plan_resize_at_marks(inputs: &ResizeInputs) -> Option<ResizePlan> {
    if inputs.equity <= 0 || inputs.multiplier == inputs.previous_multiplier {
        return None;
    }
    let target = target_notional(inputs.equity, inputs.multiplier);
    let difference = target.abs_diff(inputs.current_notional);
    if difference == 0 || difference < inputs.min_order_notional {
        return None;
    }
    Some(ResizePlan {
        target_notional: target,
        reason: ResizeReason::MultiplierChanged,
    })
}

/// Decide whether to resize under the band rule ([`ResizeRule::Band`]).
pub fn plan_resize(inputs: &ResizeInputs) -> Option<ResizePlan> {
    if inputs.equity <= 0 {
        return None;
    }
    let target = target_notional(inputs.equity, inputs.multiplier);
    let difference = target.abs_diff(inputs.current_notional);
    if difference == 0 || difference < inputs.min_order_notional {
        return None;
    }
    if inputs.multiplier != inputs.previous_multiplier {
        return Some(ResizePlan {
            target_notional: target,
            reason: ResizeReason::MultiplierChanged,
        });
    }
    if within_band(
        inputs.equity,
        inputs.current_notional,
        inputs.multiplier,
        inputs.band_bps,
    ) {
        return None;
    }
    Some(ResizePlan {
        target_notional: target,
        reason: ResizeReason::BandExceeded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(current: u128, band: u16) -> ResizeInputs {
        ResizeInputs {
            previous_multiplier: 1000,
            multiplier: 1000,
            equity: 100,
            current_notional: current,
            band_bps: band,
            min_order_notional: 1,
        }
    }

    #[test]
    fn band_is_inclusive() {
        assert!(plan_resize(&inputs(1100, 1000)).is_none());
        assert!(plan_resize(&inputs(900, 1000)).is_none());
        assert_eq!(
            plan_resize(&inputs(1101, 1000)).unwrap().reason,
            ResizeReason::BandExceeded
        );
        assert_eq!(
            plan_resize(&inputs(899, 1000)).unwrap().target_notional,
            1000
        );
    }

    #[test]
    fn multiplier_change_resizes_inside_band() {
        let mut i = inputs(1000, 1000);
        i.multiplier = 1050;
        let plan = plan_resize(&i).unwrap();
        assert_eq!(plan.reason, ResizeReason::MultiplierChanged);
        assert_eq!(plan.target_notional, 1050);
    }

    #[test]
    fn below_min_order_is_skipped() {
        let mut i = inputs(1200, 1000);
        i.min_order_notional = 500;
        assert!(plan_resize(&i).is_none());
    }

    #[test]
    fn marks_rule_ignores_any_drift() {
        // Far outside any band, but no mark fired.
        assert!(plan_resize_at_marks(&inputs(3000, 0)).is_none());
        assert!(plan_resize_at_marks(&inputs(10, 0)).is_none());
        let mut i = inputs(3000, 0);
        i.multiplier = 700;
        let plan = plan(ResizeRule::Marks, &i).unwrap();
        assert_eq!(plan.reason, ResizeReason::MultiplierChanged);
        assert_eq!(plan.target_notional, 700);
        i.min_order_notional = 3000;
        assert!(plan_resize_at_marks(&i).is_none());
    }

    #[test]
    fn no_equity_no_resize() {
        let mut i = inputs(1200, 0);
        i.equity = 0;
        assert!(plan_resize(&i).is_none());
    }
}
