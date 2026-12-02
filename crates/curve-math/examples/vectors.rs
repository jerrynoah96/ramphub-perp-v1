//! Regenerates `test-vectors/curve-math.exact.json` from the inputs in
//! `test-vectors/curve-math.json`.
//!
//! Run after an intentional change to the curve math:
//!
//! ```sh
//! cargo run -p ramphub-curve-math --example vectors
//! ```
//!
//! Both the Rust and TypeScript suites then assert their outputs equal the
//! regenerated file exactly, and the spec expectations still hold within
//! tolerance.

#[path = "../tests/support/mod.rs"]
mod support;

use serde_json::{Map, Value, json};

fn main() {
    let vectors = support::load_vectors();

    let mut simulations = Map::new();
    for vector in vectors["simulations"].as_array().expect("simulations") {
        let name = vector["name"].as_str().expect("name").to_string();
        let result = support::run_simulation(&vectors, vector);
        simulations.insert(name, support::simulation_exact(&result));
    }

    let mut evaluations = Map::new();
    for vector in vectors["evaluations"].as_array().expect("evaluations") {
        let name = vector["name"].as_str().expect("name").to_string();
        let run = support::run_evaluation(&vectors, vector);
        evaluations.insert(name, support::evaluation_exact(&run));
    }

    let mut safety = Map::new();
    for vector in vectors["safety"].as_array().expect("safety") {
        let name = vector["name"].as_str().expect("name").to_string();
        let result = support::run_safety(&vectors, vector);
        safety.insert(name, support::safety_exact(&result));
    }

    let exact = json!({
        "schemaVersion": 1,
        "generatedBy": "cargo run -p ramphub-curve-math --example vectors",
        "simulations": Value::Object(simulations),
        "evaluations": Value::Object(evaluations),
        "safety": Value::Object(safety),
    });
    let path = support::vectors_dir().join("curve-math.exact.json");
    let mut text = serde_json::to_string_pretty(&exact).expect("serialize");
    text.push('\n');
    std::fs::write(&path, text).expect("write curve-math.exact.json");
    println!("wrote {}", path.display());

    // Random differential cases: inputs and exact Rust outputs together.
    let mut random = Vec::new();
    for case in random_cases(RANDOM_CASES) {
        let mut wrapped = vectors.clone();
        let curve_name = "__random";
        wrapped["curves"][curve_name] = case["curve"].clone();
        let mut vector = case.clone();
        vector["curve"] = json!(curve_name);
        let simulation = support::simulation_exact(&support::run_simulation(&wrapped, &vector));
        // The same path under the program's rule (D-051).
        let mut at_marks = vector.clone();
        at_marks["resize"] = json!("marks");
        let simulation_marks =
            support::simulation_exact(&support::run_simulation(&wrapped, &at_marks));
        let safety = support::safety_exact(&support::run_safety(&wrapped, &vector));
        let mut entry = case;
        let resize_caps = support::resize_caps(&wrapped, &vector);
        entry["exact"] = json!({
            "simulation": simulation,
            "simulationMarks": simulation_marks,
            "resizeCaps": resize_caps,
            "safety": safety,
        });
        random.push(entry);
    }
    let random_doc = json!({
        "schemaVersion": 1,
        "generatedBy": "cargo run -p ramphub-curve-math --example vectors",
        "markets": vectors["markets"].clone(),
        "cases": random,
    });
    let path = support::vectors_dir().join("curve-math.random.json");
    let mut text = serde_json::to_string(&random_doc).expect("serialize");
    text.push('\n');
    std::fs::write(&path, text).expect("write curve-math.random.json");
    println!("wrote {}", path.display());
}

const RANDOM_CASES: usize = 250;

/// Deterministic xorshift64* generator (no external dependency so the
/// sequence never changes underneath the checked-in file).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.next() % (hi - lo + 1)
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.range(0, 99) < percent
    }
}

fn decimal(micro: u64) -> String {
    let whole = micro / 1_000_000;
    let fraction = micro % 1_000_000;
    if fraction == 0 {
        whole.to_string()
    } else {
        let text = format!("{whole}.{fraction:06}");
        text.trim_end_matches('0').to_string()
    }
}

fn multiplier_text(centi: u64) -> String {
    let whole = centi / 100;
    let fraction = centi % 100;
    if fraction == 0 {
        whole.to_string()
    } else {
        format!("{whole}.{fraction:02}")
            .trim_end_matches('0')
            .to_string()
    }
}

/// Random curves and paths for differential testing of the TypeScript mirror.
pub fn random_cases(count: usize) -> Vec<Value> {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let mut cases = Vec::new();
    let entry: u64 = 100_000_000;
    while cases.len() < count {
        let short = rng.chance(40);
        let sign = |toward_adverse: bool, offset: u64| -> Option<u64> {
            match (short, toward_adverse) {
                (false, true) | (true, false) => entry.checked_sub(offset),
                _ => Some(entry + offset),
            }
        };
        let start = rng.range(2, 20) * 100;
        let mut checkpoints = Vec::new();
        let mut distance = 0;
        for _ in 0..rng.range(0, 4) {
            distance += rng.range(50, 500);
            let price = sign(true, entry * distance / 10_000).unwrap();
            checkpoints.push(json!({ "price": decimal(price), "multiplier": multiplier_text(rng.range(100, 1500)) }));
        }
        let stop = sign(true, entry * (distance + rng.range(50, 300)) / 10_000).unwrap();
        let mut distance = 0;
        let ups = rng.range(0, 3);
        for _ in 0..ups {
            distance += rng.range(50, 500);
            let price = sign(false, entry * distance / 10_000).unwrap();
            checkpoints.push(json!({ "price": decimal(price), "multiplier": multiplier_text(rng.range(100, 2000)) }));
        }
        let take_profit = if rng.chance(70) {
            sign(false, entry * (distance + rng.range(50, 400)) / 10_000).unwrap()
        } else {
            0
        };
        let pullback = if ups > 0 && rng.chance(50) {
            if rng.chance(50) {
                json!({ "triggerKind": "bps", "trigger": rng.range(20, 400).to_string(), "multiplier": multiplier_text(rng.range(100, 800)) })
            } else {
                json!({ "triggerKind": "absolute", "trigger": decimal(rng.range(100_000, 3_000_000)), "multiplier": multiplier_text(rng.range(100, 800)) })
            }
        } else {
            Value::Null
        };
        let band: u64 = [0, 500, 1000, 2000][rng.range(0, 3) as usize];
        let buffer = rng.range(0, 150);
        let margin = rng.range(0, 400);
        let curve = json!({
            "side": if short { "short" } else { "long" },
            "entry": decimal(entry),
            "start": multiplier_text(start),
            "checkpoints": checkpoints,
            "stop": decimal(stop),
            "takeProfit": decimal(take_profit),
            "recoveryBufferBps": buffer,
            "bandBps": band,
            "safetyMarginBps": margin,
            "pullback": pullback,
        });
        // Structural validity is required for simulation cases.
        if support::params(&curve)
            .ok()
            .and_then(|p| curve_math::Curve::new(&p).ok())
            .is_none()
        {
            continue;
        }
        let mut price = entry as i64;
        let mut path = vec![decimal(entry)];
        for _ in 0..rng.range(5, 30) {
            let step = rng.range(0, 600) as i64 - 300;
            price = (price + price * step / 10_000).max(1_000_000);
            path.push(decimal(price as u64));
        }
        let market = ["fixture", "phoenix-sol", "phoenix-btc"][rng.range(0, 2) as usize];
        let collateral = decimal(rng.range(10, 5_000) * 1_000_000);
        let fee_ppm: u64 = [0, 200, 350][rng.range(0, 2) as usize];
        let min_order = decimal(rng.range(0, 2) * 500_000);
        cases.push(json!({
            "name": format!("random-{}", cases.len()),
            "curve": curve,
            "market": market,
            "collateral": collateral,
            "feePpm": fee_ppm,
            "minOrderNotional": min_order,
            "path": path,
        }));
    }
    cases
}
