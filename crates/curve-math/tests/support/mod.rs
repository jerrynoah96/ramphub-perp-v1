//! Loads `test-vectors/curve-math.json` into curve-math types.
//!
//! Shared by the vector tests and the `vectors` example that regenerates
//! `test-vectors/curve-math.exact.json`.

#![allow(dead_code)]

use std::path::PathBuf;

use curve_math::curve::{Checkpoint, Curve, CurveParams, PullbackConfig, PullbackTrigger};
use curve_math::error::CurveError;
use curve_math::eval::{CurveState, evaluate, initial_state};
use curve_math::rebalance::ResizeRule;
use curve_math::safety::{MarketRisk, ZoneKind, safe_multiplier_at, validate_safety};
use curve_math::sim::{Outcome, SimParams, SimResult, simulate};
use curve_math::types::Side;
use serde_json::{Map, Value, json};

pub const PRICE_DECIMALS: u32 = 6;
pub const MULTIPLIER_DECIMALS: u32 = 2;

pub fn vectors_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test-vectors")
}

pub fn load_vectors() -> Value {
    let path = vectors_dir().join("curve-math.json");
    let raw = std::fs::read_to_string(&path).expect("read curve-math.json");
    serde_json::from_str(&raw).expect("parse curve-math.json")
}

pub fn load_exact() -> Value {
    let path = vectors_dir().join("curve-math.exact.json");
    let raw = std::fs::read_to_string(&path).expect("read curve-math.exact.json");
    serde_json::from_str(&raw).expect("parse curve-math.exact.json")
}

/// Parse a non-negative decimal string into an integer with `decimals`
/// fractional digits. Rejects extra precision instead of rounding.
pub fn parse_fixed(value: &str, decimals: u32) -> i128 {
    let (negative, digits) = match value.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, value),
    };
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    assert!(
        fraction.len() <= decimals as usize,
        "{value} has more than {decimals} decimals"
    );
    let mut text = String::from(whole);
    text.push_str(fraction);
    for _ in fraction.len()..decimals as usize {
        text.push('0');
    }
    let parsed: i128 = text
        .parse()
        .unwrap_or_else(|_| panic!("bad decimal {value}"));
    if negative { -parsed } else { parsed }
}

pub fn price(value: &Value) -> u64 {
    parse_fixed(value.as_str().expect("price string"), PRICE_DECIMALS) as u64
}

pub fn money(value: &Value) -> i128 {
    parse_fixed(value.as_str().expect("money string"), PRICE_DECIMALS)
}

pub fn multiplier(value: &Value) -> u32 {
    parse_fixed(
        value.as_str().expect("multiplier string"),
        MULTIPLIER_DECIMALS,
    ) as u32
}

pub fn market(vectors: &Value, name: &str) -> MarketRisk {
    let spec = &vectors["markets"][name];
    assert!(spec.is_object(), "missing market {name}");
    MarketRisk {
        max_multiplier: multiplier(&spec["maxLeverage"]),
        maintenance_factor_bps: spec["maintenanceFactorBps"].as_u64().expect("factor") as u16,
    }
}

/// Curve spec with the vector's shallow overrides applied.
pub fn curve_spec(vectors: &Value, vector: &Value) -> Value {
    let name = vector["curve"].as_str().expect("curve name");
    let mut spec: Map<String, Value> = vectors["curves"][name]
        .as_object()
        .unwrap_or_else(|| panic!("missing curve {name}"))
        .clone();
    if let Some(overrides) = vector.get("overrides").and_then(Value::as_object) {
        for (key, value) in overrides {
            spec.insert(key.clone(), value.clone());
        }
    }
    Value::Object(spec)
}

pub fn params(spec: &Value) -> Result<CurveParams, CurveError> {
    let side = match spec["side"].as_str().expect("side") {
        "long" => Side::Long,
        "short" => Side::Short,
        other => panic!("bad side {other}"),
    };
    let checkpoints: Vec<Checkpoint> = spec["checkpoints"]
        .as_array()
        .expect("checkpoints")
        .iter()
        .map(|c| Checkpoint {
            price: price(&c["price"]),
            multiplier: multiplier(&c["multiplier"]),
        })
        .collect();
    let pullback = match &spec["pullback"] {
        Value::Null => None,
        p => {
            let trigger = match p["triggerKind"].as_str().expect("triggerKind") {
                "bps" => PullbackTrigger::Bps(
                    p["trigger"]
                        .as_str()
                        .expect("trigger")
                        .parse()
                        .expect("bps"),
                ),
                "absolute" => PullbackTrigger::Absolute(price(&p["trigger"])),
                other => panic!("bad trigger kind {other}"),
            };
            Some(PullbackConfig {
                trigger,
                multiplier: multiplier(&p["multiplier"]),
            })
        }
    };
    CurveParams::new(
        side,
        price(&spec["entry"]),
        multiplier(&spec["start"]),
        price(&spec["stop"]),
        price(&spec["takeProfit"]),
        &checkpoints,
        spec["recoveryBufferBps"].as_u64().expect("buffer") as u16,
        spec["bandBps"].as_u64().expect("band") as u16,
        spec["safetyMarginBps"].as_u64().expect("margin") as u16,
        pullback,
    )
}

pub fn curve(spec: &Value) -> Curve {
    Curve::new(&params(spec).expect("params")).expect("structurally valid curve")
}

pub fn outcome_name(outcome: Option<Outcome>) -> Value {
    match outcome {
        None => Value::Null,
        Some(Outcome::StopHit) => json!("stop"),
        Some(Outcome::TakeProfitHit) => json!("takeProfit"),
        Some(Outcome::Liquidated) => json!("liquidated"),
    }
}

pub fn run_simulation(vectors: &Value, vector: &Value) -> SimResult {
    let spec = curve_spec(vectors, vector);
    let curve = curve(&spec);
    let risk = market(vectors, vector["market"].as_str().expect("market"));
    let path: Vec<u64> = vector["path"]
        .as_array()
        .expect("path")
        .iter()
        .map(price)
        .collect();
    simulate(
        &SimParams {
            curve,
            risk,
            collateral: money(&vector["collateral"]),
            fee_ppm: vector["feePpm"].as_u64().expect("feePpm") as u32,
            min_order_notional: money(&vector["minOrderNotional"]) as u128,
            rule: resize_rule(vector),
        },
        &path,
    )
}

/// `"resize": "marks"` for the program's rule (D-051); the brief's fixtures
/// leave it out and use the band rule.
pub fn resize_rule(vector: &Value) -> ResizeRule {
    match vector["resize"].as_str() {
        None | Some("band") => ResizeRule::Band,
        Some("marks") => ResizeRule::Marks,
        Some(other) => panic!("unknown resize rule {other}"),
    }
}

pub fn simulation_exact(result: &SimResult) -> Value {
    let s = |v: i128| json!(v.to_string());
    let u = |v: u128| json!(v.to_string());
    json!({
        "equity": result.steps.iter().map(|x| s(x.equity)).collect::<Vec<_>>(),
        "size": result.steps.iter().map(|x| u(x.size)).collect::<Vec<_>>(),
        "multiplier": result.steps.iter().map(|x| json!(x.multiplier)).collect::<Vec<_>>(),
        "resized": result.steps.iter().map(|x| json!(x.resized)).collect::<Vec<_>>(),
        "fee": result.steps.iter().map(|x| u(x.fee)).collect::<Vec<_>>(),
        "flags": result.steps.iter().map(|x| json!(x.flags)).collect::<Vec<_>>(),
        "unprotected": result.steps.iter().map(|x| s(x.unprotected_equity)).collect::<Vec<_>>(),
        "finalEquity": s(result.final_equity),
        "resizeCount": result.resize_count,
        "totalFees": u(result.total_fees),
        "outcome": outcome_name(result.outcome),
    })
}

pub struct EvaluationRun {
    pub multipliers: Vec<u32>,
    pub states: Vec<CurveState>,
    pub flags: Vec<u16>,
}

pub fn run_evaluation(vectors: &Value, vector: &Value) -> EvaluationRun {
    let spec = curve_spec(vectors, vector);
    let curve = curve(&spec);
    let risk = market(vectors, vector["market"].as_str().expect("market"));
    let mut state = initial_state(&curve, risk.max_multiplier);
    let mut run = EvaluationRun {
        multipliers: Vec::new(),
        states: Vec::new(),
        flags: Vec::new(),
    };
    for step in vector["steps"].as_array().expect("steps") {
        let evaluation = evaluate(&curve, &state, price(&step["price"]), risk.max_multiplier);
        state = evaluation.state;
        run.multipliers.push(evaluation.multiplier);
        run.flags.push(evaluation.flags);
        run.states.push(state);
    }
    run
}

/// The resize cap (D-051) after each path price, until the stop or the
/// take-profit.
pub fn resize_caps(vectors: &Value, vector: &Value) -> Vec<u32> {
    let spec = curve_spec(vectors, vector);
    let curve = curve(&spec);
    let risk = market(vectors, vector["market"].as_str().expect("market"));
    let mut state = initial_state(&curve, risk.max_multiplier);
    let mut caps = Vec::new();
    for value in vector["path"].as_array().expect("path").iter().skip(1) {
        let price = price(value);
        let take_profit = curve.take_profit_price != 0
            && curve
                .side
                .favourable_reached(price, curve.take_profit_price);
        if curve.side.adverse_reached(price, curve.stop_price) || take_profit {
            break;
        }
        let evaluation = evaluate(&curve, &state, price, risk.max_multiplier);
        state = evaluation.state;
        caps.push(
            safe_multiplier_at(&curve, &risk, &state, price, evaluation.multiplier).expect("cap"),
        );
    }
    caps
}

pub fn evaluation_exact(run: &EvaluationRun) -> Value {
    json!({
        "multiplier": run.multipliers,
        "flags": run.flags,
        "latchedLevel": run.states.iter().map(|s| s.latched_level).collect::<Vec<_>>(),
        "upLevel": run.states.iter().map(|s| s.up_level).collect::<Vec<_>>(),
        "upMax": run.states.iter().map(|s| s.up_max).collect::<Vec<_>>(),
        "armed": run.states.iter().map(|s| s.armed).collect::<Vec<_>>(),
        "pullbackActive": run.states.iter().map(|s| s.pullback_active).collect::<Vec<_>>(),
        "peakPrice": run.states.iter().map(|s| s.peak_price.to_string()).collect::<Vec<_>>(),
    })
}

pub fn zone_kind_name(kind: ZoneKind) -> &'static str {
    match kind {
        ZoneKind::Down { .. } => "down",
        ZoneKind::Start => "start",
        ZoneKind::Up { .. } => "up",
    }
}

pub fn run_safety(vectors: &Value, vector: &Value) -> Result<(), CurveError> {
    let spec = curve_spec(vectors, vector);
    let risk = market(vectors, vector["market"].as_str().expect("market"));
    let params = params(&spec)?;
    let curve = Curve::new(&params)?;
    validate_safety(&curve, &risk)
}

pub fn safety_exact(result: &Result<(), CurveError>) -> Value {
    match result {
        Ok(()) => json!({ "ok": true }),
        Err(CurveError::UnsafeZone(v)) => json!({
            "error": "UnsafeZone",
            "code": 19,
            "zoneIndex": v.zone_index,
            "zoneKind": zone_kind_name(v.kind),
            "multiplier": v.multiplier,
            "low": v.low.to_string(),
            "high": v.high.to_string(),
            "sizingPrice": v.sizing_price.to_string(),
            "adverseBoundary": v.adverse_boundary.to_string(),
            "liquidationPrice": v.liquidation_price.to_string(),
            "requiredBound": v.required_bound.to_string(),
            "suggestedMultiplier": v.suggested_multiplier,
        }),
        Err(other) => json!({ "error": other.name(), "code": other.code() }),
    }
}
