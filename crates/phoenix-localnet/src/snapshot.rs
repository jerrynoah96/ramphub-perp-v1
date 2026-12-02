//! Build a local Phoenix exchange with the real Phoenix programs and write it
//! out as `solana-test-validator --account-dir` files.
//!
//! The exchange is the Rise localnet fixture (`phoenix-rise-litesvm-test`),
//! set up exactly as the program's real-Phoenix integration tests set it up
//! (`programs/ramphub-perp/tests/phoenix_common`), with mainnet's settings
//! where the fixture differs: gated like mainnet, no deposit cooldown. On top
//! of that:
//!
//! * the fixture's spline makers are deactivated, so the only liquidity is the
//!   order book the mirror copies from Phoenix's live market;
//! * the program's onboarder PDA holds Phoenix's trader-onboarding permission
//!   (what Ellipsis Labs would grant on mainnet, BLOCKERS.md B-003), and so
//!   does a local onboarding key standing in for the one behind Phoenix's
//!   public builder onboarding API; a local executor holds the stop-loss
//!   permission (Phoenix runs that executor on mainnet);
//! * the program is loaded with a local admin as upgrade authority and its
//!   config is initialised.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use base64::Engine;
use borsh::BorshSerialize;
use litesvm::LiteSVM;
use phoenix_rise::ix::constants::{
    PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    compute_discriminant, get_permission_address,
};
use phoenix_rise::ix::spline::{DeactivateSplineParams, create_deactivate_spline_ix};
use phoenix_rise_litesvm_test::{
    SdkLocalnetContext, SdkLocalnetProgram, default_sdk_localnet_fixture,
    find_sdk_localnet_program_paths, parse_pubkey, parse_pubkeys, sdk_localnet_seed_bytes,
};
use ramphub_perp::discriminator::instruction;
use ramphub_perp::params::InitializeConfigParams;
use serde::Serialize;
use solana_account::ReadableAccount;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

pub const PROGRAM_ID: Pubkey = Pubkey::new_from_array(ramphub_perp::ID);
const BPF_LOADER_UPGRADEABLE: Pubkey =
    solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
const NATIVE_LOADER: Pubkey = solana_pubkey::pubkey!("NativeLoader1111111111111111111111111111111");
const SYSVAR_OWNER: Pubkey = solana_pubkey::pubkey!("Sysvar1111111111111111111111111111111111111");
const FEATURE_OWNER: Pubkey = solana_pubkey::pubkey!("Feature111111111111111111111111111111111111");
const CONFIG_OWNER: Pubkey = solana_pubkey::pubkey!("Config1111111111111111111111111111111111111");
/// Programs LiteSVM ships that the validator provides itself.
const VALIDATOR_PROGRAMS: [Pubkey; 7] = [
    solana_pubkey::pubkey!("Stake11111111111111111111111111111111111111"),
    solana_pubkey::pubkey!("AddressLookupTab1e1111111111111111111111111"),
    solana_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
    solana_pubkey::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
    solana_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
    solana_pubkey::pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
    solana_pubkey::pubkey!("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"),
];

/// Seeds of the extra local signers (fixture seed derivation).
pub const ADMIN_SEED: &str = "ramphub-admin";
pub const EXECUTOR_SEED: &str = "stop-loss-executor";
/// Stands in for Phoenix's onboarding key behind its builder onboarding API.
pub const PHOENIX_ONBOARDER_SEED: &str = "phoenix-onboarder";
/// Fixture signers the mirror needs.
pub const PAYER_SEED: &str = "payer";
pub const ORACLE_SEED: &str = "price-oracle";
pub const MAKER_SEED: &str = "orderbook-trader";
pub const SPLINE_SEED: &str = "spline-trader";

/// Slot the exchange is built at; the validator warps past it.
pub const SNAPSHOT_SLOT: u64 = 200;

/// Global configuration offsets (`venue/phoenix_layout.rs`, probed in
/// `tests/phoenix_probe.rs`).
const EXCHANGE_STATUS_OFFSET: usize = 504;
const EXCHANGE_GATED: u8 = 0b10;
const DEPOSIT_COOLDOWN_OFFSET: usize = 512;

/// Phoenix permission bits (Rise SDK localnet tests).
const STOP_LOSS_PERMISSION: u64 = 1 << 2;
const TRADER_ONBOARDING_PERMISSION: u64 = 1 << 4;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    snapshot_slot: u64,
    program_id: String,
    admin: String,
    executor: String,
    onboarder: String,
    /// Fixture seeds of the signers written to `keys/`.
    keys: BTreeMap<String, String>,
    accounts: usize,
}

/// Mainnet's settings for one market (from Phoenix's public markets view).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketSettings {
    pub symbol: String,
    pub max_leverage: u64,
    pub max_size_base_lots: u64,
    pub maintenance_bps: u16,
}

pub fn snapshot(out: &Path, program_so: &Path, settings: &[MarketSettings]) -> Result<(), String> {
    let paths = find_sdk_localnet_program_paths().ok_or(
        "Phoenix/Ember binaries not found: set PHOENIX_MAINNET_BPF_PROGRAMS=1 \
         (and PHOENIX_MAINNET_RPC_URL) to fetch the mainnet programs",
    )?;
    if !program_so.exists() {
        return Err(format!(
            "{} is missing (cargo-build-sbf)",
            program_so.display()
        ));
    }
    let fixture = default_sdk_localnet_fixture().map_err(|e| format!("fixture: {e:?}"))?;
    let base_seed = fixture.keypair_base_seed.clone();
    let mut ctx = SdkLocalnetContext::new_with_programs(
        fixture,
        paths,
        [SdkLocalnetProgram::new(
            PROGRAM_ID,
            program_so.to_path_buf(),
        )],
    );
    // Build at today's wall-clock time: Phoenix accrues funding per interval
    // from its stored timestamps, so a validator starting at the real time
    // must not find them decades old.
    set_unix_time(&mut ctx.svm);
    ctx.execute_setup();
    patch_global_config(&mut ctx.svm);
    patch_markets(&mut ctx, settings)?;
    ctx.svm.warp_to_slot(SNAPSHOT_SLOT);
    set_unix_time(&mut ctx.svm);
    ctx.send_fixture_transaction("oracleSetPrices");
    ctx.send_fixture_transaction("splineUpdatePrices");
    deactivate_splines(&mut ctx)?;
    let admin = ctx.add_signer(ADMIN_SEED, 1_000_000_000_000);
    let executor = ctx.add_signer(EXECUTOR_SEED, 1_000_000_000_000);
    grant_permission(&mut ctx, executor, STOP_LOSS_PERMISSION)?;
    let onboarder = Pubkey::find_program_address(&[b"onboarder"], &PROGRAM_ID).0;
    grant_permission(&mut ctx, onboarder, TRADER_ONBOARDING_PERMISSION)?;
    let phoenix_onboarder = ctx.add_signer(PHOENIX_ONBOARDER_SEED, 1_000_000_000);
    grant_permission(&mut ctx, phoenix_onboarder, TRADER_ONBOARDING_PERMISSION)?;
    initialize_config(&mut ctx, admin)?;

    fs::create_dir_all(out.join("accounts")).map_err(|e| e.to_string())?;
    fs::create_dir_all(out.join("keys")).map_err(|e| e.to_string())?;
    let count = dump_accounts(&ctx.svm, &out.join("accounts"))?;

    let mut keys = BTreeMap::new();
    for seed in [
        ADMIN_SEED,
        EXECUTOR_SEED,
        PHOENIX_ONBOARDER_SEED,
        PAYER_SEED,
        ORACLE_SEED,
        MAKER_SEED,
        SPLINE_SEED,
    ] {
        let keypair = Keypair::new_from_array(sdk_localnet_seed_bytes(&base_seed, seed));
        write_keypair(&out.join("keys").join(format!("{seed}.json")), &keypair)?;
        keys.insert(seed.to_string(), keypair.pubkey().to_string());
    }
    let manifest = Manifest {
        snapshot_slot: SNAPSHOT_SLOT,
        program_id: PROGRAM_ID.to_string(),
        admin: admin.to_string(),
        executor: executor.to_string(),
        onboarder: onboarder.to_string(),
        keys,
        accounts: count,
    };
    write_json(&out.join("manifest.json"), &manifest)?;
    fs::write(
        out.join("fixture.json"),
        phoenix_rise_litesvm_test::DEFAULT_SDK_LOCALNET_FIXTURE_JSON,
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn set_unix_time(svm: &mut LiteSVM) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let mut clock = svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp = now;
    clock.epoch_start_timestamp = now;
    svm.set_sysvar(&clock);
}

/// Gate the exchange like mainnet and drop the fixture's deposit cooldown
/// (mainnet's is 0, `tests/phoenix_probe.rs`).
fn patch_global_config(svm: &mut LiteSVM) {
    let global = *PHOENIX_GLOBAL_CONFIGURATION;
    let mut account = svm.get_account(&global).expect("global config");
    account.data[EXCHANGE_STATUS_OFFSET] |= EXCHANGE_GATED;
    account.data[DEPOSIT_COOLDOWN_OFFSET..DEPOSIT_COOLDOWN_OFFSET + 8]
        .copy_from_slice(&0u64.to_le_bytes());
    svm.set_account(global, account).expect("set global config");
}

/// Give each market mainnet's first leverage tier and maintenance factor
/// (`venue/phoenix_layout.rs` offsets; the fixture uses 20x everywhere).
/// Tick sizes stay the fixture's (finer than mainnet for SOL and ETH).
fn patch_markets(ctx: &mut SdkLocalnetContext, settings: &[MarketSettings]) -> Result<(), String> {
    use ramphub_perp::venue::phoenix_layout::{
        ENTRY_RISK_FACTOR_0, ENTRY_TIER0_MAX_LEVERAGE, ENTRY_TIER0_UPPER_BOUND, find_market,
    };
    let map = parse_pubkey(&ctx.fixture.addresses.perp_asset_map).map_err(|e| format!("{e:?}"))?;
    let mut account = ctx.svm.get_account(&map).ok_or("perp asset map missing")?;
    for setting in settings {
        let market = ctx
            .fixture
            .markets
            .iter()
            .find(|m| m.symbol == setting.symbol)
            .ok_or_else(|| format!("no local {} market", setting.symbol))?;
        let orderbook = parse_pubkey(&market.orderbook).map_err(|e| format!("{e:?}"))?;
        let offset = find_market(&account.data, &orderbook.to_bytes())
            .ok_or_else(|| format!("{} not in the perp asset map", setting.symbol))?;
        let entry = &mut account.data[offset..];
        entry[ENTRY_TIER0_UPPER_BOUND..ENTRY_TIER0_UPPER_BOUND + 8]
            .copy_from_slice(&setting.max_size_base_lots.to_le_bytes());
        entry[ENTRY_TIER0_MAX_LEVERAGE..ENTRY_TIER0_MAX_LEVERAGE + 8]
            .copy_from_slice(&setting.max_leverage.to_le_bytes());
        entry[ENTRY_RISK_FACTOR_0..ENTRY_RISK_FACTOR_0 + 2]
            .copy_from_slice(&setting.maintenance_bps.to_le_bytes());
    }
    ctx.svm
        .set_account(map, account)
        .map_err(|e| format!("{e:?}"))
}

fn deactivate_splines(ctx: &mut SdkLocalnetContext) -> Result<(), String> {
    let addresses = ctx.fixture.addresses.clone();
    let gti = parse_pubkeys(&addresses.global_trader_index);
    let atb = parse_pubkeys(&addresses.active_trader_buffer);
    let perp_asset_map = parse_pubkey(&addresses.perp_asset_map).map_err(|e| format!("{e:?}"))?;
    let spline_trader = ctx.actor("splineTrader");
    // The market authority (fixture `payer`) removes a spline.
    let payer = ctx.signer_pubkey(PAYER_SEED);
    for market in ctx.fixture.markets.clone() {
        let ix: Instruction = create_deactivate_spline_ix(
            DeactivateSplineParams::builder()
                .authority(payer)
                .market_account(parse_pubkey(&market.orderbook).unwrap())
                .spline_collection(parse_pubkey(&market.spline).unwrap())
                .trader_account(parse_pubkey(&spline_trader.trader_account).unwrap())
                .perp_asset_map(perp_asset_map)
                .global_trader_index(gti.clone())
                .active_trader_buffer(atb.clone())
                .build()
                .map_err(|e| format!("{e:?}"))?,
        )
        .map_err(|e| format!("{e:?}"))?
        .into();
        ctx.try_send_instructions_with_metadata(vec![ix], PAYER_SEED)
            .map_err(|e| {
                format!(
                    "deactivate {} spline: {:?}\n{}",
                    market.symbol,
                    e.err,
                    e.meta.logs.join("\n")
                )
            })?;
    }
    Ok(())
}

/// Phoenix `create_permission` + `set_permission` with the fixture `payer`
/// (the exchange's risk authority), as in the Rise SDK localnet tests.
fn grant_permission(
    ctx: &mut SdkLocalnetContext,
    user: Pubkey,
    permission: u64,
) -> Result<(), String> {
    #[derive(BorshSerialize)]
    struct SetPermissionData {
        permission: u64,
        expires_at_timestamp: Option<i64>,
        allowed_signer_actions: Option<i64>,
    }
    let payer = ctx.signer_pubkey(PAYER_SEED);
    let account = get_permission_address(&payer, &user).map_err(|e| format!("{e:?}"))?;
    let create = Instruction {
        program_id: *PHOENIX_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new_readonly(payer, true),
            AccountMeta::new(account, false),
            AccountMeta::new_readonly(payer, false),
            AccountMeta::new_readonly(user, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: compute_discriminant("global:create_permission").to_vec(),
    };
    let mut data = compute_discriminant("global:set_permission").to_vec();
    data.extend(
        borsh::to_vec(&SetPermissionData {
            permission,
            expires_at_timestamp: None,
            allowed_signer_actions: None,
        })
        .unwrap(),
    );
    let set = Instruction {
        program_id: *PHOENIX_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(account, false),
            AccountMeta::new_readonly(payer, true),
            AccountMeta::new_readonly(user, false),
        ],
        data,
    };
    ctx.try_send_instructions_with_metadata(vec![create, set], PAYER_SEED)
        .map(|_| ())
        .map_err(|e| {
            format!(
                "permission for {user}: {:?}\n{}",
                e.err,
                e.meta.logs.join("\n")
            )
        })
}

/// Make `admin` the program's upgrade authority (as after a real deploy) and
/// initialise the config: generous price age for 400 ms slots, Flight off.
fn initialize_config(ctx: &mut SdkLocalnetContext, admin: Pubkey) -> Result<(), String> {
    let (program_data, _) =
        Pubkey::find_program_address(&[PROGRAM_ID.as_ref()], &BPF_LOADER_UPGRADEABLE);
    let mut account = ctx
        .svm
        .get_account(&program_data)
        .ok_or("programdata missing")?;
    account.data[12] = 1;
    account.data[13..45].copy_from_slice(admin.as_ref());
    ctx.svm
        .set_account(program_data, account)
        .map_err(|e| format!("{e:?}"))?;
    let config = Pubkey::find_program_address(&[b"config"], &PROGRAM_ID).0;
    let mut data = instruction::INITIALIZE_CONFIG.to_vec();
    data.extend(
        borsh::to_vec(&InitializeConfigParams {
            max_price_age_slots: 150,
            flight_fee_bps: 0,
            flight_enabled: false,
            flight_builder_authority: [0; 32],
            flight_builder_trader_account: [0; 32],
        })
        .unwrap(),
    );
    let ix = Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(admin, true),
            AccountMeta::new(config, false),
            AccountMeta::new_readonly(program_data, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data,
    };
    ctx.try_send_instructions_with_metadata(vec![ix], ADMIN_SEED)
        .map(|_| ())
        .map_err(|e| format!("initialize config: {:?}\n{}", e.err, e.meta.logs.join("\n")))
}

/// One `solana account --output json` file per account: the exchange's state
/// and the Phoenix and Ramphub Perp programs. Sysvars, builtins, feature
/// flags and LiteSVM's copies of the standard programs are skipped: the
/// validator brings its own, and overriding them breaks it.
fn dump_accounts(svm: &LiteSVM, dir: &Path) -> Result<usize, String> {
    let skipped: Vec<Pubkey> = VALIDATOR_PROGRAMS
        .iter()
        .flat_map(|program| {
            let data = Pubkey::find_program_address(&[program.as_ref()], &BPF_LOADER_UPGRADEABLE).0;
            [*program, data]
        })
        .collect();
    let mut count = 0;
    for (address, account) in &svm.accounts_db().inner {
        let owner = account.owner();
        if [NATIVE_LOADER, SYSVAR_OWNER, FEATURE_OWNER, CONFIG_OWNER].contains(owner)
            || skipped.contains(address)
        {
            continue;
        }
        let file = serde_json::json!({
            "pubkey": address.to_string(),
            "account": {
                "lamports": account.lamports(),
                "data": [base64::engine::general_purpose::STANDARD.encode(account.data()), "base64"],
                "owner": owner.to_string(),
                "executable": account.executable(),
                "rentEpoch": 0,
                "space": account.data().len(),
            }
        });
        write_json(&dir.join(format!("{address}.json")), &file)?;
        count += 1;
    }
    Ok(count)
}

fn write_keypair(path: &Path, keypair: &Keypair) -> Result<(), String> {
    write_json(path, &keypair.to_bytes().to_vec())
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| format!("{}: {e}", path.display()))
}
