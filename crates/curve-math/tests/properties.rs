//! Property-based tests for the curve math.

use curve_math::curve::{Checkpoint, Curve, CurveParams, PullbackConfig, PullbackTrigger};
use curve_math::eval::{CurveState, curve_multiplier, evaluate, favourable_level, initial_state};
use curve_math::rebalance::{ResizeInputs, ResizeRule, plan_resize, within_band};
use curve_math::safety::{
    MarketRisk, Zone, ZoneKind, liquidation_price, safe_multiplier_at, stop_execution_bound,
    suggest_multiplier, validate_safety, zone_safe, zones,
};
use curve_math::sim::{SimParams, notional_for_size, simulate};
use curve_math::types::{BPS_SCALE, MULTIPLIER_SCALE, SUGGESTION_STEP, Side, release_threshold};
use proptest::prelude::*;

const ENTRY: u64 = 100_000_000;

/// A random but structurally valid curve. `monotone` forces multipliers to
/// decrease outward on the adverse side and increase on the favourable side.
fn curve_strategy(monotone: bool) -> impl Strategy<Value = Curve> {
    (
        any::<bool>(),
        prop::collection::vec(1u64..=4_000, 0..=4),
        prop::collection::vec(1u64..=4_000, 0..=4),
        100u32..=2_000,
        prop::collection::vec(100u32..=2_000, 8),
        0u16..=200,
        0u16..=2_000,
        0u16..=500,
        prop::option::of((any::<bool>(), 1u64..=300, 100u32..=1_000)),
        any::<bool>(),
    )
        .prop_filter_map(
            "valid curve",
            move |(
                short,
                adverse_steps,
                favourable_steps,
                start,
                multipliers,
                buffer,
                band,
                margin,
                pullback,
                with_take_profit,
            )| {
                let side = if short { Side::Short } else { Side::Long };
                // Distances in bps of entry, accumulated outward so prices are
                // distinct and ordered.
                let mut checkpoints = Vec::new();
                let mut distance = 0u64;
                let mut previous = start;
                for (i, step) in adverse_steps.iter().enumerate() {
                    distance += step;
                    let offset = ENTRY * distance / 10_000;
                    let price = match side {
                        Side::Long => ENTRY.checked_sub(offset)?,
                        Side::Short => ENTRY + offset,
                    };
                    let mut multiplier = multipliers[i];
                    if monotone {
                        multiplier = multiplier.min(previous.saturating_sub(10)).max(100);
                        if multiplier >= previous {
                            return None;
                        }
                        previous = multiplier;
                    }
                    checkpoints.push(Checkpoint { price, multiplier });
                }
                let stop_offset = ENTRY * (distance + 50) / 10_000;
                let stop = match side {
                    Side::Long => ENTRY.checked_sub(stop_offset).filter(|p| *p > 0)?,
                    Side::Short => ENTRY + stop_offset,
                };
                let mut distance = 0u64;
                let mut previous = start;
                for (i, step) in favourable_steps.iter().enumerate() {
                    distance += step;
                    let offset = ENTRY * distance / 10_000;
                    let price = match side {
                        Side::Long => ENTRY + offset,
                        Side::Short => ENTRY.checked_sub(offset).filter(|p| *p > 0)?,
                    };
                    let mut multiplier = multipliers[4 + i];
                    if monotone {
                        multiplier = multiplier.max(previous + 10);
                        previous = multiplier;
                    }
                    checkpoints.push(Checkpoint { price, multiplier });
                }
                let take_profit = if with_take_profit {
                    let offset = ENTRY * (distance + 50) / 10_000;
                    match side {
                        Side::Long => ENTRY + offset,
                        Side::Short => ENTRY.checked_sub(offset).filter(|p| *p > 0)?,
                    }
                } else {
                    0
                };
                let pullback = if favourable_steps.is_empty() {
                    None
                } else {
                    pullback.map(|(bps, trigger, multiplier)| PullbackConfig {
                        trigger: if bps {
                            PullbackTrigger::Bps(trigger)
                        } else {
                            PullbackTrigger::Absolute(trigger * 10_000)
                        },
                        multiplier,
                    })
                };
                let params = CurveParams::new(
                    side,
                    ENTRY,
                    start,
                    stop,
                    take_profit,
                    &checkpoints,
                    buffer,
                    band,
                    margin,
                    pullback,
                )
                .ok()?;
                Curve::new(&params).ok()
            },
        )
}

fn path_strategy() -> impl Strategy<Value = Vec<u64>> {
    prop::collection::vec(-300i64..=300, 1..60).prop_map(|moves| {
        let mut price = ENTRY as i64;
        moves
            .into_iter()
            .map(|m| {
                price = (price + price * m / 10_000).max(1_000_000);
                price as u64
            })
            .collect()
    })
}

fn configured(curve: &Curve) -> Vec<u32> {
    let mut values = vec![curve.start_multiplier];
    values.extend(curve.adverse().iter().map(|c| c.multiplier));
    values.extend(curve.favourable().iter().map(|c| c.multiplier));
    if let Some(p) = curve.pullback {
        values.push(p.multiplier);
    }
    values
}

fn run(curve: &Curve, path: &[u64], max: u32) -> Vec<(u32, CurveState)> {
    let mut state = initial_state(curve, max);
    path.iter()
        .map(|&price| {
            let evaluation = evaluate(curve, &state, price, max);
            state = evaluation.state;
            (evaluation.multiplier, state)
        })
        .collect()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn multiplier_is_configured_and_capped(
        curve in curve_strategy(false),
        path in path_strategy(),
        max in 100u32..=2_500,
    ) {
        let allowed = configured(&curve);
        for (price, (multiplier, state)) in path.iter().zip(run(&curve, &path, max)) {
            prop_assert!(multiplier <= max);
            prop_assert!(allowed.contains(&multiplier) || multiplier == max);
            prop_assert!(multiplier <= curve_multiplier(&curve, *price));
            if state.latched_level > 0 {
                let latched = curve.adverse()[usize::from(state.latched_level) - 1].multiplier;
                prop_assert!(multiplier <= latched);
            }
        }
    }

    #[test]
    fn step_down_is_immediate(curve in curve_strategy(true), path in path_strategy()) {
        for (price, (multiplier, _)) in path.iter().zip(run(&curve, &path, 10_000)) {
            for checkpoint in curve.adverse() {
                if curve.side.adverse_reached(*price, checkpoint.price) {
                    prop_assert!(multiplier <= checkpoint.multiplier);
                }
            }
        }
    }

    /// REVIEW.md M-2: an up level applies at its price the first time; once
    /// it has applied, it steps down at once when price falls back below it
    /// and returns only at its buffered threshold.
    #[test]
    fn up_levels_return_only_past_their_buffer(
        curve in curve_strategy(false),
        path in path_strategy(),
    ) {
        let mut state = initial_state(&curve, 10_000);
        for &price in &path {
            let before = state;
            let after = evaluate(&curve, &before, price, 10_000).state;
            let reached = favourable_level(&curve, price);
            // Never beyond what the price reaches: losing a level is immediate.
            prop_assert!(after.up_level <= reached);
            if after.up_level < before.up_level {
                prop_assert_eq!(after.up_level, reached);
            }
            for level in (before.up_level + 1)..=after.up_level {
                let checkpoint = curve.favourable()[usize::from(level) - 1];
                let threshold = if level <= before.up_max {
                    release_threshold(curve.side, checkpoint.price, curve.recovery_buffer_bps)
                } else {
                    checkpoint.price
                };
                prop_assert!(curve.side.favourable_reached(price, threshold));
            }
            prop_assert!(after.up_max >= after.up_level);
            state = after;
        }
    }

    /// REVIEW.md M-4: the stop's execution bound is never looser than the
    /// gap bound, and never tighter than the liquidation price of any
    /// position the curve can hold at the stop (so it never refuses a fill
    /// that could return something to the owner).
    #[test]
    fn stop_bound_never_cuts_above_liquidation(
        curve in curve_strategy(false),
        max in 200u32..=5_000,
        maintenance in 1_000u16..=9_000,
        beyond_bps in 0u64..=3_000,
        leverage_scale in 0u64..=20_000,
    ) {
        let risk = MarketRisk { max_multiplier: max, maintenance_factor_bps: maintenance };
        let bound = stop_execution_bound(&curve, &risk, 5_000).unwrap();
        let stop = curve.stop_price;
        let gap = match curve.side {
            Side::Long => stop.div_ceil(2),
            Side::Short => stop + stop / 2,
        };
        match curve.side {
            Side::Long => prop_assert!(bound >= gap && bound <= stop),
            Side::Short => prop_assert!(bound <= gap && bound >= stop),
        }
        // A position sized at or beyond the stop, at any leverage from the
        // lowest multiplier less the band and 1% upward.
        let mut lowest = curve.adverse().iter().chain(curve.favourable())
            .map(|c| c.multiplier).fold(curve.start_multiplier, u32::min);
        if let Some(p) = curve.pullback { lowest = lowest.min(p.multiplier); }
        lowest = lowest.min(max);
        let floor = lowest as u64 * (10_000 - curve.band_bps as u64 - 100) / 10_000;
        let leverage = (floor + floor * leverage_scale / 10_000).max(1) as u32;
        let sizing = match curve.side {
            Side::Long => stop + stop * beyond_bps / 10_000,
            Side::Short => stop - stop * beyond_bps / 10_000,
        };
        let liquidation = liquidation_price(curve.side, sizing, leverage, 0, &risk).unwrap();
        // The new bound only tightens the gap bound up to where the position
        // would be liquidated anyway.
        match curve.side {
            Side::Long => prop_assert!(bound <= liquidation.max(gap),
                "bound {bound} above liquidation {liquidation} and gap {gap}"),
            Side::Short => prop_assert!(bound >= liquidation.min(gap),
                "bound {bound} below liquidation {liquidation} and gap {gap}"),
        }
    }

    #[test]
    fn pullback_only_reduces_risk(curve in curve_strategy(false), path in path_strategy()) {
        let mut without = curve;
        without.pullback = None;
        let with_pullback = run(&curve, &path, 10_000);
        let without_pullback = run(&without, &path, 10_000);
        for ((a, _), (b, _)) in with_pullback.iter().zip(&without_pullback) {
            prop_assert!(a <= b);
        }
    }

    #[test]
    fn larger_buffer_never_raises_leverage(
        curve in curve_strategy(true),
        path in path_strategy(),
        extra in 0u16..=500,
    ) {
        let mut wider = curve;
        wider.recovery_buffer_bps = curve.recovery_buffer_bps + extra;
        let narrow = run(&curve, &path, 10_000);
        let wide = run(&wider, &path, 10_000);
        for ((n, _), (w, _)) in narrow.iter().zip(&wide) {
            prop_assert!(w <= n);
        }
    }

    #[test]
    fn peak_is_best_price_seen(curve in curve_strategy(false), path in path_strategy()) {
        let mut best = ENTRY;
        for (price, (_, state)) in path.iter().zip(run(&curve, &path, 10_000)) {
            if curve.side.strictly_better(*price, best) {
                best = *price;
            }
            prop_assert_eq!(state.peak_price, best);
        }
    }

    #[test]
    fn release_threshold_never_early(price in 1u64..(1 << 40), buffer in 0u16..=2_000) {
        let long = release_threshold(Side::Long, price, buffer) as u128;
        prop_assert!(long * BPS_SCALE as u128 >= price as u128 * (BPS_SCALE as u128 + buffer as u128));
        let short = release_threshold(Side::Short, price, buffer) as u128;
        prop_assert!(short * BPS_SCALE as u128 <= price as u128 * (BPS_SCALE as u128 - buffer as u128));
    }

    #[test]
    fn suggestion_is_highest_safe_step(
        curve in curve_strategy(false),
        max in 200u32..=2_500,
        factor in 0u16..=6_000,
    ) {
        let risk = MarketRisk { max_multiplier: max, maintenance_factor_bps: factor };
        for zone in zones(&curve).as_slice() {
            let suggestion = suggest_multiplier(
                curve.side, zone, curve.band_bps, curve.safety_margin_bps, &risk,
            ).unwrap();
            if suggestion == 0 {
                prop_assert!(!zone_safe(
                    curve.side, zone, 100, curve.band_bps, curve.safety_margin_bps, &risk,
                ).unwrap());
                continue;
            }
            prop_assert!(suggestion <= max);
            prop_assert!(zone_safe(
                curve.side, zone, suggestion, curve.band_bps, curve.safety_margin_bps, &risk,
            ).unwrap());
            let next = suggestion + SUGGESTION_STEP;
            if next <= max {
                prop_assert!(!zone_safe(
                    curve.side, zone, next, curve.band_bps, curve.safety_margin_bps, &risk,
                ).unwrap());
            }
        }
    }

    /// The resize cap (D-051) never raises leverage, a capped size is safe,
    /// and on a validated curve it never binds where the zone was checked.
    #[test]
    fn resize_cap_binds_only_where_a_zone_was_not_checked(
        raw in curve_strategy(false),
        path in path_strategy(),
        factor in 0u16..=6_000,
        make_safe in any::<bool>(),
    ) {
        let risk = MarketRisk { max_multiplier: 2_500, maintenance_factor_bps: factor };
        // Half the cases are lowered to each zone's suggestion, so the
        // validated branch below is exercised.
        let curve = if make_safe { safe_version(&raw, &risk) } else { Some(raw) };
        let Some(curve) = curve else { return Ok(()); };
        let validated = validate_safety(&curve, &risk).is_ok();
        prop_assert!(!make_safe || validated);
        let list = zones(&curve);
        let mut state = initial_state(&curve, risk.max_multiplier);
        for price in path {
            let past_stop = curve.side.adverse_reached(price, curve.stop_price);
            let past_take_profit = curve.take_profit_price != 0
                && curve.side.favourable_reached(price, curve.take_profit_price);
            if past_stop || past_take_profit {
                break;
            }
            let evaluation = evaluate(&curve, &state, price, risk.max_multiplier);
            state = evaluation.state;
            let multiplier = evaluation.multiplier;
            let cap = safe_multiplier_at(&curve, &risk, &state, price, multiplier).unwrap();
            prop_assert!(cap <= multiplier);
            prop_assert!(cap >= multiplier.min(100));
            let kind = if state.latched_level > 0 {
                ZoneKind::Down { level: state.latched_level }
            } else if state.up_level > 0 {
                ZoneKind::Up { level: state.up_level }
            } else {
                ZoneKind::Start
            };
            let zone = *list.as_slice().iter().find(|z| z.kind == kind).unwrap();
            let at_price = Zone { sizing_price: Some(price), ..zone };
            if cap > 100 {
                prop_assert!(zone_safe(
                    curve.side, &at_price, cap, curve.band_bps, curve.safety_margin_bps, &risk,
                ).unwrap());
            }
            let checked = match (zone.sizing_price, curve.side) {
                (Some(s), Side::Long) => price <= s,
                (Some(s), Side::Short) => price >= s,
                (None, _) => false,
            };
            if validated && checked && curve.band_bps == 0 {
                prop_assert_eq!(cap, multiplier);
            }
        }
    }

    #[test]
    fn safety_is_monotone_in_settings(
        curve in curve_strategy(false),
        factor in 0u16..=6_000,
    ) {
        let risk = MarketRisk { max_multiplier: 2_500, maintenance_factor_bps: factor };
        if validate_safety(&curve, &risk).is_ok() {
            let mut looser = curve;
            looser.band_bps = curve.band_bps / 2;
            looser.safety_margin_bps = curve.safety_margin_bps / 2;
            prop_assert!(validate_safety(&looser, &risk).is_ok());
            let lighter = MarketRisk { max_multiplier: 2_500, maintenance_factor_bps: factor / 2 };
            prop_assert!(validate_safety(&curve, &lighter).is_ok());
        }
    }

    #[test]
    fn band_decision_is_consistent(
        equity in 1i128..1_000_000_000_000,
        current in 0u128..10_000_000_000_000,
        multiplier in 100u32..=2_000,
        band in 0u16..=5_000,
    ) {
        let plan = plan_resize(&ResizeInputs {
            previous_multiplier: multiplier,
            multiplier,
            equity,
            current_notional: current,
            band_bps: band,
            min_order_notional: 0,
        });
        let inside = within_band(equity, current, multiplier, band);
        if inside {
            prop_assert!(plan.is_none());
        } else {
            let target = equity as u128 * multiplier as u128 / MULTIPLIER_SCALE as u128;
            prop_assert_eq!(plan.is_some(), target != current);
        }
    }

    #[test]
    fn simulated_leverage_never_exceeds_target_after_resize(
        curve in curve_strategy(false),
        path in path_strategy(),
        fee in 0u32..=1_000,
    ) {
        let risk = MarketRisk { max_multiplier: 2_000, maintenance_factor_bps: 0 };
        let mut full_path = vec![ENTRY];
        full_path.extend(path);
        let result = simulate(
            &SimParams {
                curve,
                risk,
                collateral: 100_000_000,
                fee_ppm: fee,
                min_order_notional: 0,
                rule: ResizeRule::Band,
            },
            &full_path,
        );
        for step in &result.steps {
            if step.resized && step.size > 0 && step.equity > 0 {
                let notional = notional_for_size(step.size, step.price);
                // After a resize the position is at most `multiplier` times the
                // equity measured before the fee was charged.
                let bound = (step.equity as u128 + step.fee + 1)
                    * step.multiplier as u128 / MULTIPLIER_SCALE as u128 + 1;
                prop_assert!(notional <= bound, "notional {} bound {}", notional, bound);
            }
        }
    }

    /// The program's rule (D-051): the position changes only when a mark
    /// fires, and a curve without marks is never resized.
    #[test]
    fn at_marks_the_position_changes_only_when_a_mark_fires(
        curve in curve_strategy(false),
        path in path_strategy(),
        fee in 0u32..=1_000,
    ) {
        let risk = MarketRisk { max_multiplier: 2_000, maintenance_factor_bps: 0 };
        let mut full_path = vec![ENTRY];
        full_path.extend(path);
        let result = simulate(
            &SimParams {
                curve,
                risk,
                collateral: 100_000_000,
                fee_ppm: fee,
                min_order_notional: 0,
                rule: ResizeRule::Marks,
            },
            &full_path,
        );
        for pair in result.steps.windows(2) {
            let (before, step) = (&pair[0], &pair[1]);
            if step.outcome.is_some() {
                break;
            }
            if step.resized {
                prop_assert_ne!(step.multiplier, before.multiplier);
            } else {
                prop_assert_eq!(step.size, before.size);
            }
        }
        if curve.adverse_len == 0 && curve.favourable_len == 0 {
            prop_assert_eq!(result.resize_count, 0);
        }
    }
}

/// `curve` with band 0 and every zone's multiplier lowered to its suggested
/// safe multiplier; `None` when a zone has none.
fn safe_version(curve: &Curve, risk: &MarketRisk) -> Option<Curve> {
    let mut params = curve.to_params();
    params.band_bps = 0;
    let base = Curve::new(&params).ok()?;
    let adverse_len = base.adverse().len();
    for zone in zones(&base).as_slice() {
        let suggestion =
            suggest_multiplier(base.side, zone, 0, base.safety_margin_bps, risk).ok()?;
        if suggestion == 0 {
            return None;
        }
        let safe = zone.multiplier.min(suggestion);
        match zone.kind {
            ZoneKind::Start => params.start_multiplier = safe,
            ZoneKind::Down { level } => {
                params.checkpoints[usize::from(level) - 1].multiplier = safe;
            }
            ZoneKind::Up { level } => {
                params.checkpoints[adverse_len + usize::from(level) - 1].multiplier = safe;
            }
        }
    }
    if let Some(pullback) = params.pullback.as_mut() {
        pullback.multiplier = pullback.multiplier.min(risk.max_multiplier);
    }
    Curve::new(&params).ok()
}

#[test]
fn strategy_produces_rich_curves() {
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    let mut runner = TestRunner::deterministic();
    let strategy = curve_strategy(false);
    let (mut with_adverse, mut with_favourable, mut shorts, mut pullbacks) = (0, 0, 0, 0);
    for _ in 0..500 {
        let curve = strategy.new_tree(&mut runner).unwrap().current();
        with_adverse += usize::from(curve.adverse_len > 0);
        with_favourable += usize::from(curve.favourable_len > 0);
        shorts += usize::from(curve.side == Side::Short);
        pullbacks += usize::from(curve.pullback.is_some());
    }
    assert!(with_adverse > 250, "adverse {with_adverse}");
    assert!(with_favourable > 250, "favourable {with_favourable}");
    assert!(shorts > 150, "shorts {shorts}");
    assert!(pullbacks > 100, "pullbacks {pullbacks}");
}
