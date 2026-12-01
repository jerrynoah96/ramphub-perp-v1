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
}
