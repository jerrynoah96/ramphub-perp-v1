//! Pure leverage-curve math for Ramphub Perp.
//!
//! This crate has no I/O and no Solana dependencies. The on-chain program, the
//! crank and the test-vector generator all use it; `packages/curve-math-ts`
//! mirrors it line for line and both are checked against the shared vectors in
//! `test-vectors/curve-math.json`.
//!
//! Core rule: `target_notional = equity * effective_multiplier(price, state)`.
//!
//! * [`curve`]: curve definition and structural validation,
//! * [`eval`]: the effective multiplier (checkpoints, recovery buffer,
//!   pullback protection, market cap),
//! * [`rebalance`]: the rebalancing band,
//! * [`safety`]: per-zone liquidation safety with suggested fixes,
//! * [`sim`]: price-path simulation (needs the `alloc` feature).

#![cfg_attr(not(feature = "std"), no_std)]
#![forbid(unsafe_code)]

#[cfg(feature = "alloc")]
extern crate alloc;

pub mod curve;
pub mod error;
pub mod eval;
pub mod rebalance;
pub mod safety;
#[cfg(feature = "alloc")]
pub mod sim;
pub mod types;

pub use curve::{
    Checkpoint, Curve, CurveParams, DEFAULT_BAND_BPS, DEFAULT_PULLBACK_MULTIPLIER,
    DEFAULT_PULLBACK_TRIGGER_BPS, DEFAULT_RECOVERY_BUFFER_BPS, DEFAULT_SAFETY_MARGIN_BPS,
    MultiplierRole, PullbackConfig, PullbackTrigger,
};
pub use error::CurveError;
pub use eval::{CurveState, Evaluation, evaluate, flags, initial_state};
pub use rebalance::{
    ResizeInputs, ResizePlan, ResizeReason, ResizeRule, plan, plan_resize, plan_resize_at_marks,
    target_notional,
};
pub use safety::{MarketRisk, Zone, ZoneKind, ZoneViolation, validate_safety, zones};
pub use types::{BPS_SCALE, MAX_CHECKPOINTS, MULTIPLIER_SCALE, Side};

/// Validate a curve completely: structure, market maximum and zone safety.
pub fn validate(params: &CurveParams, risk: &MarketRisk) -> Result<Curve, CurveError> {
    let curve = Curve::new(params)?;
    safety::validate_safety(&curve, risk)?;
    Ok(curve)
}
