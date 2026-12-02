//! Price-path simulator.
//!
//! Replays a path of observed prices through the curve the same way the
//! program and crank do: mark-to-market, check the native stop and
//! take-profit, evaluate the multiplier, then resize when the chosen
//! [`ResizeRule`] says so. All values are integers so Rust and TypeScript produce identical
//! results:
//!
//! * prices and money share one unit (micro-USD in the test vectors),
//! * position size is in base units scaled by [`SIZE_SCALE`],
//! * fees are charged in parts per million of traded notional and rounded up.

use alloc::vec::Vec;

use crate::curve::Curve;
use crate::eval::{CurveState, evaluate, initial_state};
use crate::rebalance::{ResizeInputs, ResizeRule, plan, target_notional};
use crate::safety::{MarketRisk, safe_multiplier_at};
use crate::types::{BPS_SCALE, MULTIPLIER_SCALE, Side};

/// Position size scale: `1_000_000_000` = 1 base unit.
pub const SIZE_SCALE: u128 = 1_000_000_000;
/// Fee scale: parts per million of traded notional.
pub const FEE_SCALE: u128 = 1_000_000;

/// How a simulated position ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    StopHit,
    TakeProfitHit,
    Liquidated,
}

/// Simulation inputs.
#[derive(Clone, Copy, Debug)]
pub struct SimParams {
    pub curve: Curve,
    pub risk: MarketRisk,
    /// Starting collateral.
    pub collateral: i128,
    /// Taker fee in parts per million (Phoenix `takerFeeMicro`).
    pub fee_ppm: u32,
    /// Smallest adjustment worth placing, in money units.
    pub min_order_notional: u128,
    /// When to resize: only at the owner's marks (the program), or also on
    /// band drift (the brief's fixtures).
    pub rule: ResizeRule,
}

/// State after one observed price.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SimStep {
    pub price: u64,
    /// Equity after PnL and any fee charged at this step.
    pub equity: i128,
    /// Position size after this step (0 once closed).
    pub size: u128,
    pub multiplier: u32,
    pub resized: bool,
    pub fee: u128,
    pub flags: u16,
    pub outcome: Option<Outcome>,
    /// Equity of an unprotected position with the same entry, collateral and
    /// starting leverage, never resized and without stop or take-profit.
    pub unprotected_equity: i128,
}

/// Result of [`simulate`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimResult {
    /// One entry per path price; index 0 is the open at the entry price.
    pub steps: Vec<SimStep>,
    pub final_equity: i128,
    pub resize_count: u32,
    pub total_fees: u128,
    pub outcome: Option<Outcome>,
    pub final_state: CurveState,
}

/// Fee for trading `size` at `price`, rounded up.
pub fn fee_for(size: u128, price: u64, fee_ppm: u32) -> u128 {
    if fee_ppm == 0 || size == 0 {
        return 0;
    }
    (size * price as u128 * fee_ppm as u128).div_ceil(SIZE_SCALE * FEE_SCALE)
}

/// Position size (scaled) for a notional at `price`, rounded down.
pub fn size_for_notional(notional: u128, price: u64) -> u128 {
    notional * SIZE_SCALE / price as u128
}

/// Notional of a scaled size at `price`, rounded down.
pub fn notional_for_size(size: u128, price: u64) -> u128 {
    size * price as u128 / SIZE_SCALE
}

fn pnl(side: Side, size: u128, from: u64, to: u64) -> i128 {
    let delta = to as i128 - from as i128;
    let raw = size as i128 * delta / SIZE_SCALE as i128;
    match side {
        Side::Long => raw,
        Side::Short => -raw,
    }
}

/// True when equity is at or below the maintenance requirement.
fn liquidatable(equity: i128, notional: u128, risk: &MarketRisk) -> bool {
    if equity <= 0 {
        return true;
    }
    // maintenance = notional * factor / (BPS * max_leverage)
    let lhs = equity as u128 * BPS_SCALE as u128 * risk.max_multiplier as u128;
    let rhs = notional * risk.maintenance_factor_bps as u128 * MULTIPLIER_SCALE as u128;
    lhs <= rhs
}

/// Simulate a price path. `path[0]` is the opening price.
pub fn simulate(params: &SimParams, path: &[u64]) -> SimResult {
    let curve = &params.curve;
    let side = curve.side;
    let max = params.risk.max_multiplier;
    let mut steps = Vec::with_capacity(path.len());
    let mut total_fees = 0u128;
    let mut resize_count = 0u32;

    let Some(&open_price) = path.first() else {
        return SimResult {
            steps,
            final_equity: params.collateral,
            resize_count,
            total_fees,
            outcome: None,
            final_state: initial_state(curve, max),
        };
    };

    let mut state = initial_state(curve, max);
    let mut equity = params.collateral;
    let open_notional = target_notional(equity, state.effective_multiplier);
    let mut size = size_for_notional(open_notional, open_price);
    let open_fee = fee_for(size, open_price, params.fee_ppm);
    equity -= open_fee as i128;
    total_fees += open_fee;

    // Unprotected comparison: same open, never touched again.
    let unprotected_size = size;
    let unprotected_start = equity;
    let mut unprotected_dead = false;

    steps.push(SimStep {
        price: open_price,
        equity,
        size,
        multiplier: state.effective_multiplier,
        resized: true,
        fee: open_fee,
        flags: 0,
        outcome: None,
        unprotected_equity: unprotected_start,
    });

    let mut outcome = None;
    let mut previous_price = open_price;
    for &price in &path[1..] {
        // Unprotected position marked from the open price.
        let unprotected_equity = if unprotected_dead {
            0
        } else {
            let value = unprotected_start + pnl(side, unprotected_size, open_price, price);
            let notional = notional_for_size(unprotected_size, price);
            if liquidatable(value, notional, &params.risk) {
                unprotected_dead = true;
                0
            } else {
                value
            }
        };

        equity += pnl(side, size, previous_price, price);
        previous_price = price;

        let stop_hit = side.adverse_reached(price, curve.stop_price);
        let take_profit_hit =
            curve.take_profit_price != 0 && side.favourable_reached(price, curve.take_profit_price);
        let notional_now = notional_for_size(size, price);
        let liquidated =
            !stop_hit && !take_profit_hit && liquidatable(equity, notional_now, &params.risk);
        if stop_hit || take_profit_hit || liquidated {
            let fee = if liquidated {
                0
            } else {
                fee_for(size, price, params.fee_ppm)
            };
            equity -= fee as i128;
            total_fees += fee;
            let ended = if stop_hit {
                Outcome::StopHit
            } else if take_profit_hit {
                Outcome::TakeProfitHit
            } else {
                equity = equity.max(0);
                Outcome::Liquidated
            };
            outcome = Some(ended);
            steps.push(SimStep {
                price,
                equity,
                size: 0,
                multiplier: state.effective_multiplier,
                resized: false,
                fee,
                flags: 0,
                outcome,
                unprotected_equity,
            });
            break;
        }

        let evaluation = evaluate(curve, &state, price, max);
        let plan = plan(
            params.rule,
            &ResizeInputs {
                previous_multiplier: state.effective_multiplier,
                multiplier: evaluation.multiplier,
                equity,
                current_notional: notional_now,
                band_bps: curve.band_bps,
                min_order_notional: params.min_order_notional,
            },
        );
        let mut fee = 0u128;
        let resized = if let Some(plan) = plan {
            // The program's cap on a resize far from where its zone was
            // checked (D-051).
            let target = match params.rule {
                ResizeRule::Marks => {
                    let safe = safe_multiplier_at(
                        curve,
                        &params.risk,
                        &evaluation.state,
                        price,
                        evaluation.multiplier,
                    )
                    .unwrap_or(evaluation.multiplier);
                    if safe < evaluation.multiplier {
                        target_notional(equity, safe)
                    } else {
                        plan.target_notional
                    }
                }
                ResizeRule::Band => plan.target_notional,
            };
            let new_size = size_for_notional(target, price);
            fee = fee_for(new_size.abs_diff(size), price, params.fee_ppm);
            equity -= fee as i128;
            total_fees += fee;
            size = new_size;
            resize_count += 1;
            true
        } else {
            false
        };
        state = evaluation.state;
        steps.push(SimStep {
            price,
            equity,
            size,
            multiplier: evaluation.multiplier,
            resized,
            fee,
            flags: evaluation.flags,
            outcome: None,
            unprotected_equity,
        });
    }

    SimResult {
        final_equity: equity,
        steps,
        resize_count,
        total_fees,
        outcome,
        final_state: state,
    }
}
