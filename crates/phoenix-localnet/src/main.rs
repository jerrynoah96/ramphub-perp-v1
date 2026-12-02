//! `phoenix-localnet`: a local Phoenix exchange for Ramphub Perp, running
//! Phoenix's real programs on `solana-test-validator`.
//!
//! ```text
//! phoenix-localnet snapshot <out-dir> <ramphub_perp.so> [<markets.json>]
//! phoenix-localnet mirror <snapshot-dir> <rpc-url>
//! ```

mod mirror;
mod onboard;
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
      triggered conditional orders
  phoenix-localnet onboard-ixs <snapshot-dir> <rpc-url> <trader-authority> <fee-payer> [max-positions]
      print the register and onboard instructions in the shape of Phoenix's
      /v1/exchange/build-register-ixs response";

fn onboard_ixs(
    dir: &std::path::Path,
    rpc_url: &str,
    authority: &str,
    fee_payer: &str,
    max_positions: Option<&str>,
) -> Result<(), String> {
    use solana_signer::Signer;
    let text = std::fs::read_to_string(dir.join("fixture.json")).map_err(|e| e.to_string())?;
    let fixture: phoenix_rise_litesvm_test::SdkLocalnetFixture =
        serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let key = std::fs::read_to_string(
        dir.join("keys")
            .join(format!("{}.json", snapshot::PHOENIX_ONBOARDER_SEED)),
    )
    .map_err(|e| e.to_string())?;
    let bytes: Vec<u8> = serde_json::from_str(&key).map_err(|e| e.to_string())?;
    let onboarder = solana_keypair::Keypair::try_from(bytes.as_slice())
        .map_err(|e| e.to_string())?
        .pubkey();
    let parse = |value: &str, name: &str| {
        value
            .parse::<solana_pubkey::Pubkey>()
            .map_err(|_| format!("{name} is not an address: {value}"))
    };
    let max_positions = match max_positions {
        Some(text) => text
            .parse::<u64>()
            .map_err(|_| "max-positions is a number".to_string())?,
        None => onboard::DEFAULT_MAX_POSITIONS,
    };
    if !(32..=128).contains(&max_positions) {
        return Err("max-positions must be 32 to 128 (the API's range)".into());
    }
    let trader_authority = parse(authority, "trader-authority")?;
    let rpc = solana_rpc_client::rpc_client::RpcClient::new(rpc_url.to_string());
    let exists = rpc
        .get_account(&onboard::trader_address(&trader_authority, 0))
        .is_ok();
    let request = onboard::OnboardRequest {
        trader_authority,
        fee_payer: parse(fee_payer, "fee-payer")?,
        max_positions,
        include_register: !exists,
    };
    let instructions = onboard::onboard_instructions(&fixture, onboarder, &request)?;
    println!(
        "{}",
        onboard::response_json(&instructions, onboarder, &request)
    );
    Ok(())
}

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
        ["onboard-ixs", dir, rpc, authority, fee_payer, rest @ ..] => onboard_ixs(
            &PathBuf::from(dir),
            rpc,
            authority,
            fee_payer,
            rest.first().copied(),
        ),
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
