//! Findings of the internal security review (REVIEW.md) on the curve math.

use curve_math::safety::liquidation_price;
use curve_math::{CurveParams, MarketRisk, Side, validate};

/// SOL-like risk: 15x maximum, maintenance half of initial margin.
const RISK: MarketRisk = MarketRisk {
    max_multiplier: 1_500,
    maintenance_factor_bps: 5_000,
};

fn curve(side: Side, stop: u64, take_profit: u64) -> CurveParams {
    // Entry 100.00 (price in cents), 15x, no checkpoints, 10% band, 2% margin.
    CurveParams::new(
        side,
        10_000,
        1_500,
        stop,
        take_profit,
        &[],
        50,
        1_000,
        200,
        None,
    )
    .unwrap()
}

/// Review finding: with no take-profit and no up checkpoint, the start zone
/// was checked without a sizing price, so the stop never mattered.
#[test]
#[ignore = "REVIEW.md H-1: fails until fixed"]
fn a_curve_without_take_profit_must_still_survive_to_its_stop() {
    for (side, stop) in [(Side::Long, 5_000), (Side::Short, 15_000)] {
        let liq = liquidation_price(side, 10_000, 1_500, 1_000, &RISK).unwrap();
        eprintln!("{side:?}: liquidation of the opened position {liq}, stop {stop}");
        assert!(
            validate(&curve(side, stop, 0), &RISK).is_err(),
            "{side:?} 15x with the stop 50% away and no take-profit must be rejected"
        );
    }
}

/// Review finding: an up checkpoint has no recovery buffer, so a price that
/// jitters by one tick across it changes the multiplier on every crossing
/// (each one a tipped resize). After one step back down, the higher
/// multiplier should return only past the buffer, as for down checkpoints.
#[test]
#[ignore = "REVIEW.md M-2: fails until fixed"]
fn a_price_jittering_on_an_up_checkpoint_steps_at_most_once_each_way() {
    use curve_math::curve::Checkpoint;
    use curve_math::{evaluate, initial_state};
    let params = CurveParams::new(
        Side::Long,
        10_000,
        300,
        9_000,
        0,
        &[Checkpoint {
            price: 10_300,
            multiplier: 400,
        }],
        50,
        1_000,
        200,
        None,
    )
    .unwrap();
    let curve = validate(&params, &RISK)
        .map_err(|e| format!("{e:?}"))
        .unwrap();
    let mut state = initial_state(&curve, RISK.max_multiplier);
    let mut changes = 0;
    for i in 0..20 {
        let price = if i % 2 == 0 { 10_300 } else { 10_299 };
        let evaluation = evaluate(&curve, &state, price, RISK.max_multiplier);
        if evaluation.multiplier != state.effective_multiplier {
            changes += 1;
        }
        state = evaluation.state;
    }
    eprintln!("multiplier changes over 20 one-tick oscillations: {changes}");
    assert!(changes <= 2, "{changes} multiplier changes");
}
