//! Effective multiplier evaluation.
//!
//! [`evaluate`] is a pure state transition: given the curve, the persisted
//! [`CurveState`] and an observed price it returns the next state and the
//! effective multiplier. Rules, in order:
//!
//! 1. **Peak.** A strictly better price than the stored peak becomes the new
//!    peak and releases an active pullback cap.
//! 2. **Arming.** Pullback protection arms once price reaches the first up
//!    checkpoint.
//! 3. **Recovery buffer latch.** Reaching a down checkpoint latches it
//!    immediately. A latched checkpoint is released (the higher multiplier above
//!    it may return) only once price recovers to the buffered threshold
//!    `P * (1 + buffer)` for a long (`P * (1 - buffer)` for a short).
//! 4. **Curve lookup.** Down checkpoints apply at or beyond their price, up
//!    checkpoints at or beyond theirs, the start multiplier in between. An up
//!    checkpoint applies at `Q` the first time; once it has applied, falling
//!    back below it steps down at once and it returns only at its buffered
//!    threshold `Q * (1 + buffer)` (mirrored for a short), like a down
//!    checkpoint's latch, so a price resting on a level cannot resize on every
//!    tick (REVIEW.md M-2).
//! 5. **Pullback cap.** When armed and price is at least the trigger away from
//!    the peak, the pullback multiplier caps leverage until a new peak.
//! 6. The effective multiplier is the lowest applicable value, capped at the
//!    market maximum.

use crate::curve::{Curve, PullbackTrigger};
use crate::types::{BPS_SCALE, Side, mul_div_ceil, mul_div_floor, release_threshold};

/// Persisted per-policy curve state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CurveState {
    /// Number of down checkpoints currently latched (0 = none). Level `k`
    /// means `curve.adverse()[k - 1]` is the deepest latched checkpoint.
    pub latched_level: u8,
    /// Pullback protection is armed.
    pub armed: bool,
    /// Pullback cap is active.
    pub pullback_active: bool,
    /// Best price observed since entry (highest for a long, lowest for a short).
    pub peak_price: u64,
    /// Effective multiplier currently targeted.
    pub effective_multiplier: u32,
    /// Number of up checkpoints currently applied (a prefix of `favourable`).
    pub up_level: u8,
    /// Highest up level applied since entry (or the last curve edit): those
    /// levels, once lost, return only at their buffered threshold.
    pub up_max: u8,
}

/// Reason flags produced by an evaluation.
pub mod flags {
    /// A deeper down checkpoint latched.
    pub const CHECKPOINT_DOWN: u16 = 1 << 0;
    /// A latched down checkpoint was released by the recovery buffer.
    pub const BUFFER_RELEASE: u16 = 1 << 1;
    /// The pullback cap became active.
    pub const PULLBACK_CAP: u16 = 1 << 2;
    /// The pullback cap was released by a new peak.
    pub const PULLBACK_RELEASE: u16 = 1 << 3;
    /// A new peak price was recorded.
    pub const PEAK_UPDATE: u16 = 1 << 4;
    /// Pullback protection armed.
    pub const ARMED: u16 = 1 << 5;
    /// The effective multiplier changed.
    pub const MULTIPLIER_CHANGED: u16 = 1 << 6;
    /// The market maximum capped the multiplier.
    pub const MARKET_CAP: u16 = 1 << 7;
}

/// Result of [`evaluate`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Evaluation {
    pub state: CurveState,
    /// Effective multiplier after every rule.
    pub multiplier: u32,
    /// Multiplier from the plain curve lookup at this price.
    pub curve_multiplier: u32,
    /// Bitwise OR of [`flags`].
    pub flags: u16,
}

impl Evaluation {
    /// True when any persisted state changed.
    pub fn state_changed(&self, previous: &CurveState) -> bool {
        self.state != *previous
    }
}

/// Initial state for a freshly opened position at the entry price.
pub fn initial_state(curve: &Curve, market_max_multiplier: u32) -> CurveState {
    let seed = CurveState {
        latched_level: 0,
        armed: false,
        pullback_active: false,
        peak_price: curve.entry_price,
        effective_multiplier: 0,
        up_level: 0,
        up_max: 0,
    };
    evaluate(curve, &seed, curve.entry_price, market_max_multiplier).state
}

/// Number of down checkpoints reached at `price` (a prefix of `adverse`).
pub fn adverse_level(curve: &Curve, price: u64) -> u8 {
    let mut level = 0u8;
    for checkpoint in curve.adverse() {
        if curve.side.adverse_reached(price, checkpoint.price) {
            level += 1;
        } else {
            break;
        }
    }
    level
}

/// Number of up checkpoints reached at `price` (a prefix of `favourable`).
pub fn favourable_level(curve: &Curve, price: u64) -> u8 {
    let mut level = 0u8;
    for checkpoint in curve.favourable() {
        if curve.side.favourable_reached(price, checkpoint.price) {
            level += 1;
        } else {
            break;
        }
    }
    level
}

/// Up levels applied at `price`, given the previous state: levels already
/// applied stay while price is at or beyond them (falling back below one
/// steps down at once); a newly reached level applies at its price the first
/// time and at its buffered threshold when it has applied before
/// (`level <= state.up_max`).
pub fn up_level(curve: &Curve, state: &CurveState, price: u64) -> u8 {
    let reached = favourable_level(curve, price);
    let applied = state.up_level.min(curve.favourable_len);
    if reached <= applied {
        return reached;
    }
    let mut level = applied;
    while level < reached {
        let checkpoint = curve.favourable()[usize::from(level)];
        let next = level + 1;
        let held = next <= state.up_max;
        let threshold = if held {
            release_threshold(curve.side, checkpoint.price, curve.recovery_buffer_bps)
        } else {
            checkpoint.price
        };
        if curve.side.favourable_reached(price, threshold) {
            level = next;
        } else {
            break;
        }
    }
    level
}

/// Plain zone lookup without latch or pullback.
pub fn curve_multiplier(curve: &Curve, price: u64) -> u32 {
    let down = adverse_level(curve, price);
    if down > 0 {
        return curve.adverse()[usize::from(down) - 1].multiplier;
    }
    let up = favourable_level(curve, price);
    if up > 0 {
        return curve.favourable()[usize::from(up) - 1].multiplier;
    }
    curve.start_multiplier
}

/// Price at or beyond which the pullback cap applies for a given peak.
///
/// Rounded toward the peak so the cap never applies later than the exact
/// threshold.
pub fn pullback_trigger_price(side: Side, peak: u64, trigger: PullbackTrigger) -> u64 {
    match (side, trigger) {
        (Side::Long, PullbackTrigger::Bps(bps)) => {
            let keep = (BPS_SCALE as u64).saturating_sub(bps) as u128;
            mul_div_ceil(peak as u128, keep, BPS_SCALE as u128).map_or(0, |v| v as u64)
        }
        (Side::Long, PullbackTrigger::Absolute(distance)) => peak.saturating_sub(distance),
        (Side::Short, PullbackTrigger::Bps(bps)) => {
            let grow = (BPS_SCALE as u64).saturating_add(bps) as u128;
            mul_div_floor(peak as u128, grow, BPS_SCALE as u128)
                .map_or(u64::MAX, |v| v.min(u64::MAX as u128) as u64)
        }
        (Side::Short, PullbackTrigger::Absolute(distance)) => peak.saturating_add(distance),
    }
}

/// Evaluate the curve at `price`.
pub fn evaluate(
    curve: &Curve,
    state: &CurveState,
    price: u64,
    market_max_multiplier: u32,
) -> Evaluation {
    let side = curve.side;
    let mut next = *state;
    let mut reason = 0u16;

    // 1. Peak tracking. A strictly better price is a new peak and releases
    //    the pullback cap.
    if next.peak_price == 0 || side.strictly_better(price, next.peak_price) {
        next.peak_price = price;
        reason |= flags::PEAK_UPDATE;
        if next.pullback_active {
            next.pullback_active = false;
            reason |= flags::PULLBACK_RELEASE;
        }
    }

    // 2. Arming: once any up checkpoint has been reached.
    if curve.pullback.is_some() && !next.armed && favourable_level(curve, price) > 0 {
        next.armed = true;
        reason |= flags::ARMED;
    }

    // 3. Recovery-buffer latch. Release first, then latch deeper levels.
    let reached = adverse_level(curve, price);
    let mut latched = next.latched_level.min(curve.adverse_len);
    while latched > 0 {
        let checkpoint = curve.adverse()[usize::from(latched) - 1];
        let threshold = release_threshold(side, checkpoint.price, curve.recovery_buffer_bps);
        if side.favourable_reached(price, threshold) {
            latched -= 1;
        } else {
            break;
        }
    }
    if latched < next.latched_level {
        reason |= flags::BUFFER_RELEASE;
    }
    if reached > latched {
        if reached > next.latched_level {
            reason |= flags::CHECKPOINT_DOWN;
        }
        latched = reached;
    }
    next.latched_level = latched;

    // 4. Up levels with their recovery buffer, then the curve lookup.
    let up = up_level(curve, &next, price);
    next.up_level = up;
    next.up_max = next.up_max.min(curve.favourable_len).max(up);
    let curve_mult = curve_multiplier(curve, price);
    let down = adverse_level(curve, price);
    let held = if down > 0 {
        curve.adverse()[usize::from(down) - 1].multiplier
    } else if up > 0 {
        curve.favourable()[usize::from(up) - 1].multiplier
    } else {
        curve.start_multiplier
    };
    // The buffer only ever delays a higher multiplier: an up level set lower
    // than the zone below it applies at once.
    let mut multiplier = curve_mult.min(held);
    if latched > 0 {
        multiplier = multiplier.min(curve.adverse()[usize::from(latched) - 1].multiplier);
    }

    // 5. Pullback cap.
    if let Some(pullback) = curve.pullback {
        if next.armed && !next.pullback_active {
            let trigger = pullback_trigger_price(side, next.peak_price, pullback.trigger);
            if side.adverse_reached(price, trigger) {
                next.pullback_active = true;
                reason |= flags::PULLBACK_CAP;
            }
        }
        if next.pullback_active {
            multiplier = multiplier.min(pullback.multiplier);
        }
    }

    // 6. Market maximum.
    if market_max_multiplier > 0 && multiplier > market_max_multiplier {
        multiplier = market_max_multiplier;
        reason |= flags::MARKET_CAP;
    }

    if multiplier != state.effective_multiplier {
        reason |= flags::MULTIPLIER_CHANGED;
    }
    next.effective_multiplier = multiplier;

    Evaluation {
        state: next,
        multiplier,
        curve_multiplier: curve_mult,
        flags: reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::curve::{Checkpoint, CurveParams, PullbackConfig};

    const USD: u64 = 1_000_000;

    fn fixture(pullback: Option<PullbackConfig>, buffer_bps: u16) -> Curve {
        let checkpoints = [
            Checkpoint {
                price: 97 * USD,
                multiplier: 700,
            },
            Checkpoint {
                price: 95 * USD,
                multiplier: 500,
            },
            Checkpoint {
                price: 92 * USD,
                multiplier: 300,
            },
            Checkpoint {
                price: 103 * USD,
                multiplier: 1200,
            },
            Checkpoint {
                price: 106 * USD,
                multiplier: 1500,
            },
        ];
        let params = CurveParams::new(
            Side::Long,
            100 * USD,
            1000,
            90 * USD,
            110 * USD,
            &checkpoints,
            buffer_bps,
            0,
            200,
            pullback,
        )
        .unwrap();
        Curve::new(&params).unwrap()
    }

    #[test]
    fn zones_match_fixture_table() {
        let curve = fixture(None, 0);
        let expect = [
            (91, 300),
            (92, 300),
            (93, 500),
            (95, 500),
            (96, 700),
            (97, 700),
            (98, 1000),
            (102, 1000),
            (103, 1200),
            (105, 1200),
            (106, 1500),
            (109, 1500),
        ];
        for (price, multiplier) in expect {
            assert_eq!(
                curve_multiplier(&curve, price * USD),
                multiplier,
                "price {price}"
            );
        }
    }

    #[test]
    fn step_down_is_immediate_and_buffer_delays_recovery() {
        let curve = fixture(None, 50);
        let mut state = initial_state(&curve, 2000);
        assert_eq!(state.effective_multiplier, 1000);
        let eval = evaluate(&curve, &state, 97 * USD, 2000);
        assert_eq!(eval.multiplier, 700);
        assert_ne!(eval.flags & flags::CHECKPOINT_DOWN, 0);
        state = eval.state;
        // 97.4 < 97 * 1.005 = 97.485: still 7x.
        let eval = evaluate(&curve, &state, 97_400_000, 2000);
        assert_eq!(eval.multiplier, 700);
        state = eval.state;
        let eval = evaluate(&curve, &state, 97_485_000, 2000);
        assert_eq!(eval.multiplier, 1000);
        assert_ne!(eval.flags & flags::BUFFER_RELEASE, 0);
    }

    #[test]
    fn pullback_cap_sticks_until_new_peak() {
        let curve = fixture(
            Some(PullbackConfig {
                trigger: PullbackTrigger::Absolute(USD),
                multiplier: 500,
            }),
            0,
        );
        let mut state = initial_state(&curve, 2000);
        for price in [101, 102, 103, 104, 105, 106, 107, 108] {
            state = evaluate(&curve, &state, price * USD, 2000).state;
        }
        assert!(state.armed);
        let eval = evaluate(&curve, &state, 107 * USD, 2000);
        assert_eq!(eval.multiplier, 500);
        state = eval.state;
        // Back to the old peak: not a new peak, cap stays.
        let eval = evaluate(&curve, &state, 108 * USD, 2000);
        assert_eq!(eval.multiplier, 500);
        state = eval.state;
        let eval = evaluate(&curve, &state, 109 * USD, 2000);
        assert_eq!(eval.multiplier, 1500);
        assert_ne!(eval.flags & flags::PULLBACK_RELEASE, 0);
    }

    #[test]
    fn market_cap_applies() {
        let curve = fixture(None, 0);
        let state = initial_state(&curve, 800);
        assert_eq!(state.effective_multiplier, 800);
    }
}
