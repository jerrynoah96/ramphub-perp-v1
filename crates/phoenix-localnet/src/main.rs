//! `phoenix-localnet`: a local Phoenix exchange for Ramphub Perp, running
//! Phoenix's real programs on `solana-test-validator`.
//!
//! ```text
//! phoenix-localnet snapshot <out-dir> <ramphub_perp.so> [<markets.json>]
//! phoenix-localnet mirror <snapshot-dir> <rpc-url>
//! ```

mod mirror;
mod snapshot;

use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "usage:
  phoenix-localnet snapshot <out-dir> <ramphub_perp.so> [<markets.json>]
      build the exchange (needs PHOENIX_MAINNET_BPF_PROGRAMS=1) and write
      validator account files, keys and a manifest to <out-dir>; markets.json
      ([{symbol, maxLeverage, maxSizeBaseLots, maintenanceBps}]) applies
      mainnet's leverage tier and maintenance factor
  phoenix-localnet mirror <snapshot-dir> <rpc-url>
      apply live market messages from stdin to the local exchange and execute
      triggered conditional orders";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["snapshot", out, program] => {
            snapshot::snapshot(&PathBuf::from(out), &PathBuf::from(program), &[])
        }
        ["snapshot", out, program, markets] => std::fs::read_to_string(markets)
            .map_err(|e| format!("{markets}: {e}"))
            .and_then(|text| {
                serde_json::from_str::<Vec<snapshot::MarketSettings>>(&text)
                    .map_err(|e| e.to_string())
            })
            .and_then(|settings| {
                snapshot::snapshot(&PathBuf::from(out), &PathBuf::from(program), &settings)
            }),
        ["mirror", dir, rpc] => mirror::run(&PathBuf::from(dir), rpc),
        ["inspect", dir, rpc, symbol] => mirror::inspect(&PathBuf::from(dir), rpc, symbol),
        ["conditionals", dir, rpc] => mirror::conditionals(&PathBuf::from(dir), rpc),
        _ => Err(USAGE.to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
