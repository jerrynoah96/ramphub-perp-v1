//! Shared test vectors: spec expectations within tolerance, and bit-exact
//! agreement with `test-vectors/curve-math.exact.json` (the same file the
//! TypeScript mirror is checked against).
//!
//! Fee-enabled variants use Phoenix's 2 bps taker fee (`takerFeeMicro = 200`,
//! see DECISIONS.md D-011), charged on the traded notional of every resize and
//! on the opening and closing orders, rounded up. Hand calculation of the first
//! steps:
//!
//! Scenario A with fees (long 10x, 100 USD collateral, entry 100):
//!
//! * open: notional 1000, fee 1000 * 0.0002 = 0.20, equity 99.80, size 10.
//! * 99: PnL -10 -> 89.80. Target 898 -> size 898 / 99 = 9.070707; traded
//!   0.929293 * 99 = 92.00, fee 0.0184 -> equity **89.7816**.
//! * 98: PnL -9.070707 -> 80.710893. Target 807.108929 -> size 8.235805; traded
//!   0.834902 * 98 = 81.8204, fee 0.016364 -> equity **80.6945**.
//!
//! Scenario B with fees:
//!
//! * open: equity 99.80, size 10.
//! * 101: PnL +10 -> 109.80. Target 1098 -> size 10.871287; traded 0.871287 *
//!   101 = 88.00, fee 0.0176 -> equity **109.7824**.
//! * 102: PnL +10.871287 -> 120.653687. Target 1206.536871 -> size 11.828793;
//!   traded 0.957506 * 102 = 97.6656, fee 0.019533 -> equity **120.6342**.
//!
//! Over the full A path fees cost 0.2650 (49.6213 without fees, 49.3563 with);
//! over B they cost 2.2644 (310.6176 vs 308.3532) because the position is
//! larger.

mod support;

use serde_json::Value;
use support::*;

fn tolerance(expected: &Value) -> i128 {
    expected
        .get("tolerance")
        .map(|t| parse_fixed(t.as_str().expect("tolerance"), PRICE_DECIMALS))
        .unwrap_or(0)
}

fn assert_close(label: &str, actual: i128, expected: &Value, tol: i128) {
    let expected_value = money(expected);
    let diff = (actual - expected_value).abs();
    assert!(
        diff <= tol,
        "{label}: actual {:.6} expected {} (diff {:.6} > tol {:.6})",
        actual as f64 / 1e6,
        expected.as_str().unwrap(),
        diff as f64 / 1e6,
        tol as f64 / 1e6
    );
}

#[test]
fn simulations_match_spec_and_exact_outputs() {
    let vectors = load_vectors();
    let exact = load_exact();
    for vector in vectors["simulations"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let result = run_simulation(&vectors, vector);
        let expected = &vector["expected"];
        let tol = tolerance(expected);

        // Equity after every step after the open.
        if let Some(series) = expected.get("equity").and_then(Value::as_array) {
            assert_eq!(series.len(), result.steps.len() - 1, "{name}: step count");
            for (i, value) in series.iter().enumerate() {
                assert_close(
                    &format!("{name} step {}", i + 1),
                    result.steps[i + 1].equity,
                    value,
                    tol,
                );
            }
        }
        if let Some(series) = expected.get("equityFirstSteps").and_then(Value::as_array) {
            for (i, value) in series.iter().enumerate() {
                assert_close(
                    &format!("{name} step {}", i + 1),
                    result.steps[i + 1].equity,
                    value,
                    tol,
                );
            }
        }
        if let Some(value) = expected.get("final") {
            assert_close(&format!("{name} final"), result.final_equity, value, tol);
        }
        if let Some(value) = expected.get("peakEquity") {
            let peak = result.steps.iter().map(|s| s.equity).max().unwrap();
            assert_close(&format!("{name} peak"), peak, value, tol);
        }
        if let Some(value) = expected.get("unprotectedFinal") {
            assert_close(
                &format!("{name} unprotected"),
                result.steps.last().unwrap().unprotected_equity,
                value,
                tol,
            );
        }
        if let Some(outcome) = expected.get("outcome") {
            assert_eq!(&outcome_name(result.outcome), outcome, "{name}: outcome");
        }
        if let Some(indices) = expected.get("resizedAt").and_then(Value::as_array) {
            let actual: Vec<u64> = result
                .steps
                .iter()
                .enumerate()
                .skip(1)
                .filter(|(_, s)| s.resized)
                .map(|(i, _)| i as u64)
                .collect();
            let wanted: Vec<u64> = indices.iter().map(|v| v.as_u64().unwrap()).collect();
            assert_eq!(actual, wanted, "{name}: resize steps");
        }

        assert_eq!(
            simulation_exact(&result),
            exact["simulations"][name],
            "{name}: differs from curve-math.exact.json (regenerate with \
             `cargo run -p ramphub-curve-math --example vectors` if intended)"
        );
    }
}

#[test]
fn evaluations_match_spec_and_exact_outputs() {
    let vectors = load_vectors();
    let exact = load_exact();
    for vector in vectors["evaluations"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let run = run_evaluation(&vectors, vector);
        for (i, step) in vector["steps"].as_array().unwrap().iter().enumerate() {
            assert_eq!(
                run.multipliers[i],
                multiplier(&step["multiplier"]),
                "{name}: step {i} at price {}",
                step["price"]
            );
        }
        assert_eq!(evaluation_exact(&run), exact["evaluations"][name], "{name}");
    }
}

#[test]
fn safety_matches_spec_and_exact_outputs() {
    let vectors = load_vectors();
    let exact = load_exact();
    for vector in vectors["safety"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let result = run_safety(&vectors, vector);
        let produced = safety_exact(&result);
        let expected = &vector["expected"];
        if expected.get("ok").and_then(Value::as_bool) == Some(true) {
            assert!(result.is_ok(), "{name}: expected ok, got {produced}");
        } else {
            let error = expected["error"].as_str().unwrap();
            assert_eq!(produced["error"], error, "{name}: {produced}");
            for (field, value) in expected.as_object().unwrap() {
                match field.as_str() {
                    "error" => {}
                    "zoneIndex" => assert_eq!(produced["zoneIndex"], *value, "{name}"),
                    "zoneKind" => assert_eq!(produced["zoneKind"], *value, "{name}"),
                    "multiplier" | "suggestedMultiplier" => {
                        assert_eq!(
                            produced[field.as_str()].as_u64().unwrap() as u32,
                            multiplier(value),
                            "{name}: {field}"
                        )
                    }
                    "sizingPrice" | "adverseBoundary" | "liquidationPrice" | "requiredBound" => {
                        assert_eq!(
                            produced[field.as_str()].as_str().unwrap(),
                            price(value).to_string(),
                            "{name}: {field}"
                        )
                    }
                    "liquidationInsideNextZone" => {
                        // The next zone in the adverse direction for a long is
                        // (next checkpoint below, adverse boundary].
                        let liquidation: u64 = produced["liquidationPrice"]
                            .as_str()
                            .unwrap()
                            .parse()
                            .unwrap();
                        let boundary: u64 = produced["adverseBoundary"]
                            .as_str()
                            .unwrap()
                            .parse()
                            .unwrap();
                        let spec = curve_spec(&vectors, vector);
                        let curve = curve(&spec);
                        let next_floor = curve
                            .adverse()
                            .iter()
                            .map(|c| c.price)
                            .find(|p| *p < boundary)
                            .unwrap_or(curve.stop_price);
                        assert_eq!(
                            liquidation <= boundary && liquidation > next_floor,
                            value.as_bool().unwrap(),
                            "{name}: liquidation {liquidation} vs zone ({next_floor}, {boundary}]"
                        );
                    }
                    other => panic!("{name}: unknown expectation {other}"),
                }
            }
        }
        assert_eq!(produced, exact["safety"][name], "{name}");
    }
}

#[test]
fn random_differential_cases_match() {
    let path = vectors_dir().join("curve-math.random.json");
    let doc: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert!(cases.len() >= 200);
    for case in cases {
        let mut wrapped = doc.clone();
        wrapped["curves"] = serde_json::json!({ "__random": case["curve"].clone() });
        let mut vector = case.clone();
        vector["curve"] = serde_json::json!("__random");
        let name = case["name"].as_str().unwrap();
        assert_eq!(
            simulation_exact(&run_simulation(&wrapped, &vector)),
            case["exact"]["simulation"],
            "{name}"
        );
        let mut at_marks = vector.clone();
        at_marks["resize"] = serde_json::json!("marks");
        assert_eq!(
            simulation_exact(&run_simulation(&wrapped, &at_marks)),
            case["exact"]["simulationMarks"],
            "{name} at marks"
        );
        assert_eq!(
            serde_json::json!(resize_caps(&wrapped, &vector)),
            case["exact"]["resizeCaps"],
            "{name} resize caps"
        );
        assert_eq!(
            safety_exact(&run_safety(&wrapped, &vector)),
            case["exact"]["safety"],
            "{name}"
        );
    }
}
