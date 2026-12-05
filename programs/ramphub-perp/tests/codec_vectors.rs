//! Program interface vectors shared with the TypeScript SDK
//! (`packages/sdk`): discriminators, error codes, account layouts with sample
//! accounts, and Borsh-encoded instruction parameters.
//!
//! The test fails when `test-vectors/program-codec.json` is out of date.
//! Regenerate it after an intentional interface change with:
//!
//! ```sh
//! UPDATE_VECTORS=1 cargo test -p ramphub-perp --test codec_vectors
//! ```
#![cfg(not(feature = "stub-venue"))]
#![recursion_limit = "256"]

use std::mem::offset_of;

use ramphub_perp::discriminator::{account, event, instruction};
use ramphub_perp::error::RamphubError;
use ramphub_perp::events::{StepAction, StepEvent};
use ramphub_perp::params::{
    CheckpointParam, ClosePolicyParams, CreatePolicyParams, CurveSettings, InitializeConfigParams,
    PullbackParam, RebalanceParams, TopUpTipsParams, UpdateConfigParams, UpdateCurveParams,
};
use ramphub_perp::state::config::Config;
use ramphub_perp::state::policy::{CheckpointRecord, Policy};
use ramphub_perp::venue::VenueParams;
use serde_json::{Map, Value, json};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn key(seed: u8) -> [u8; 32] {
    core::array::from_fn(|i| seed.wrapping_add(i as u8))
}

fn bs58(bytes: &[u8; 32]) -> String {
    solana_pubkey::Pubkey::new_from_array(*bytes).to_string()
}

fn curve() -> CurveSettings {
    CurveSettings {
        side: 1,
        start_multiplier: 1_000,
        stop_price: 110_000,
        take_profit_price: 90_000,
        checkpoints: vec![
            CheckpointParam {
                price: 103_000,
                multiplier: 700,
            },
            CheckpointParam {
                price: 97_000,
                multiplier: 1_200,
            },
        ],
        recovery_buffer_bps: 50,
        band_bps: 1_000,
        safety_margin_bps: 200,
        pullback: Some(PullbackParam {
            trigger_kind: 1,
            trigger_value: 100,
            multiplier: 500,
        }),
    }
}

fn curve_json(curve: &CurveSettings) -> Value {
    json!({
        "side": curve.side,
        "startMultiplier": curve.start_multiplier,
        "stopPrice": curve.stop_price.to_string(),
        "takeProfitPrice": curve.take_profit_price.to_string(),
        "checkpoints": curve.checkpoints.iter().map(|c| json!({
            "price": c.price.to_string(),
            "multiplier": c.multiplier,
        })).collect::<Vec<_>>(),
        "recoveryBufferBps": curve.recovery_buffer_bps,
        "bandBps": curve.band_bps,
        "safetyMarginBps": curve.safety_margin_bps,
        "pullback": curve.pullback.map(|p| json!({
            "triggerKind": p.trigger_kind,
            "triggerValue": p.trigger_value.to_string(),
            "multiplier": p.multiplier,
        })),
    })
}

fn venue() -> VenueParams {
    VenueParams {
        global_trader_index_count: 3,
        active_trader_buffer_count: 2,
        flight: true,
        onboarding: 1,
    }
}

fn venue_json(venue: &VenueParams) -> Value {
    json!({
        "globalTraderIndexCount": venue.global_trader_index_count,
        "activeTraderBufferCount": venue.active_trader_buffer_count,
        "flight": venue.flight,
        "onboarding": venue.onboarding,
    })
}

fn params() -> Value {
    let create = CreatePolicyParams {
        policy_id: 7,
        collateral: 250_000_000,
        curve: curve(),
        max_slippage_bps: 100,
        tip_lamports: 5_000,
        tip_deposit: 50_000_000,
        min_entry_price: 99_000,
        max_entry_price: 101_000,
        venue: venue(),
        child_subaccount: 173,
        limit_price: 98_500,
    };
    let mut no_pullback = curve();
    no_pullback.pullback = None;
    no_pullback.side = 0;
    let update = UpdateCurveParams {
        curve: no_pullback.clone(),
        max_slippage_bps: 50,
        tip_lamports: 10_000,
        venue: VenueParams::default(),
    };
    let config = InitializeConfigParams {
        max_price_age_slots: 25,
        flight_fee_bps: 5,
        flight_enabled: true,
        flight_builder_authority: key(1),
        flight_builder_trader_account: key(2),
    };
    let update_config = UpdateConfigParams {
        max_price_age_slots: 30,
        flight_fee_bps: 0,
        flight_enabled: false,
        flight_builder_authority: key(3),
        flight_builder_trader_account: key(4),
        new_policies_paused: true,
    };
    json!({
        "createPolicy": {
            "value": {
                "policyId": "7",
                "collateral": "250000000",
                "curve": curve_json(&create.curve),
                "maxSlippageBps": 100,
                "tipLamports": "5000",
                "tipDeposit": "50000000",
                "minEntryPrice": "99000",
                "maxEntryPrice": "101000",
                "venue": venue_json(&create.venue),
                "childSubaccount": 173,
                "limitPrice": "98500",
            },
            "hex": hex(&borsh::to_vec(&create).unwrap()),
        },
        "rebalance": {
            "value": { "venue": venue_json(&venue()), "recordOnly": true },
            "hex": hex(&borsh::to_vec(&RebalanceParams { venue: venue(), record_only: true }).unwrap()),
        },
        "updateCurve": {
            "value": {
                "curve": curve_json(&update.curve),
                "maxSlippageBps": 50,
                "tipLamports": "10000",
                "venue": venue_json(&update.venue),
            },
            "hex": hex(&borsh::to_vec(&update).unwrap()),
        },
        "closePolicy": {
            "value": { "maxSlippageBps": 300, "venue": venue_json(&venue()) },
            "hex": hex(&borsh::to_vec(&ClosePolicyParams { max_slippage_bps: 300, venue: venue() }).unwrap()),
        },
        "partialClose": {
            "value": { "shareBps": 2500, "maxSlippageBps": 150, "venue": venue_json(&venue()) },
            "hex": hex(&borsh::to_vec(&ramphub_perp::params::PartialCloseParams {
                share_bps: 2_500,
                max_slippage_bps: 150,
                venue: venue(),
            }).unwrap()),
        },
        "topUpTips": {
            "value": { "amount": "123456789" },
            "hex": hex(&borsh::to_vec(&TopUpTipsParams { amount: 123_456_789 }).unwrap()),
        },
        "initializeConfig": {
            "value": {
                "maxPriceAgeSlots": "25",
                "flightFeeBps": 5,
                "flightEnabled": true,
                "flightBuilderAuthority": bs58(&key(1)),
                "flightBuilderTraderAccount": bs58(&key(2)),
            },
            "hex": hex(&borsh::to_vec(&config).unwrap()),
        },
        "updateConfig": {
            "value": {
                "maxPriceAgeSlots": "30",
                "flightFeeBps": 0,
                "flightEnabled": false,
                "flightBuilderAuthority": bs58(&key(3)),
                "flightBuilderTraderAccount": bs58(&key(4)),
                "newPoliciesPaused": true,
            },
            "hex": hex(&borsh::to_vec(&update_config).unwrap()),
        },
    })
}

macro_rules! offsets {
    ($ty:ty { $($field:ident),* $(,)? }) => {{
        let mut map = Map::new();
        $( map.insert(stringify!($field).to_string(), json!(offset_of!($ty, $field))); )*
        Value::Object(map)
    }};
}

fn sample_policy() -> (Policy, Value) {
    let mut policy: Policy = bytemuck::Zeroable::zeroed();
    policy.discriminator = account::POLICY;
    policy.owner = key(10);
    policy.market = key(20);
    policy.parent_trader = key(30);
    policy.child_trader = key(40);
    policy.policy_id = 9;
    policy.entry_price = 100_000;
    policy.stop_price = 90_000;
    policy.take_profit_price = 110_000;
    policy.pullback_trigger_value = 1_000;
    policy.peak_price = 104_000;
    policy.tip_lamports = 5_000;
    policy.step_counter = 12;
    policy.last_resize_slot = 1_000_001;
    policy.last_update_slot = 1_000_002;
    policy.created_at = 1_700_000_000;
    policy.collateral_deposited = 100_000_000;
    policy.position_base_lots = -1_234;
    policy.last_equity = 98_765_432;
    policy.last_price = 101_500;
    policy.tick_size = 100;
    policy.checkpoints[0] = CheckpointRecord {
        price: 97_000,
        multiplier: 700,
        _padding: 0,
    };
    policy.checkpoints[1] = CheckpointRecord {
        price: 103_000,
        multiplier: 1_200,
        _padding: 0,
    };
    policy.start_multiplier = 1_000;
    policy.effective_multiplier = 700;
    policy.pullback_multiplier = 500;
    policy.asset_id = 2;
    policy.max_multiplier = 1_500;
    policy.recovery_buffer_bps = 50;
    policy.band_bps = 1_000;
    policy.safety_margin_bps = 200;
    policy.max_slippage_bps = 100;
    policy.maintenance_factor_bps = 5_000;
    policy.version = 1;
    policy.bump = 254;
    policy.authority_bump = 253;
    policy.tip_vault_bump = 252;
    policy.status = 1;
    policy.side = 1;
    policy.checkpoint_count = 2;
    policy.latched_level = 1;
    policy.armed = 1;
    policy.pullback_active = 0;
    policy.pullback_enabled = 1;
    policy.pullback_trigger_kind = 1;
    policy.base_lot_decimals = -2;
    policy.up_level = 2;
    policy.up_max = 3;
    let fields = json!({
        "owner": bs58(&policy.owner),
        "market": bs58(&policy.market),
        "parentTrader": bs58(&policy.parent_trader),
        "childTrader": bs58(&policy.child_trader),
        "policyId": "9",
        "entryPrice": "100000",
        "stopPrice": "90000",
        "takeProfitPrice": "110000",
        "pullbackTriggerValue": "1000",
        "peakPrice": "104000",
        "tipLamports": "5000",
        "stepCounter": "12",
        "lastResizeSlot": "1000001",
        "lastUpdateSlot": "1000002",
        "createdAt": "1700000000",
        "collateralDeposited": "100000000",
        "positionBaseLots": "-1234",
        "lastEquity": "98765432",
        "lastPrice": "101500",
        "tickSize": "100",
        "checkpoints": [
            { "price": "97000", "multiplier": 700 },
            { "price": "103000", "multiplier": 1200 },
        ],
        "startMultiplier": 1000,
        "effectiveMultiplier": 700,
        "pullbackMultiplier": 500,
        "assetId": 2,
        "maxMultiplier": 1500,
        "recoveryBufferBps": 50,
        "bandBps": 1000,
        "safetyMarginBps": 200,
        "maxSlippageBps": 100,
        "maintenanceFactorBps": 5000,
        "version": 1,
        "bump": 254,
        "authorityBump": 253,
        "tipVaultBump": 252,
        "status": 1,
        "side": 1,
        "latchedLevel": 1,
        "upLevel": 2,
        "upMax": 3,
        "armed": true,
        "pullbackActive": false,
        "pullbackEnabled": true,
        "pullbackTriggerKind": 1,
        "baseLotDecimals": -2,
    });
    (policy, fields)
}

fn sample_config() -> (Config, Value) {
    let mut config: Config = bytemuck::Zeroable::zeroed();
    config.discriminator = account::CONFIG;
    config.admin = key(50);
    config.flight_builder_authority = key(60);
    config.flight_builder_trader_account = key(70);
    config.max_price_age_slots = 25;
    config.flight_fee_bps = 5;
    config.version = 1;
    config.bump = 255;
    config.new_policies_paused = 0;
    config.flight_enabled = 1;
    config.event_authority_bump = 251;
    let fields = json!({
        "admin": bs58(&config.admin),
        "flightBuilderAuthority": bs58(&config.flight_builder_authority),
        "flightBuilderTraderAccount": bs58(&config.flight_builder_trader_account),
        "maxPriceAgeSlots": "25",
        "flightFeeBps": 5,
        "version": 1,
        "bump": 255,
        "newPoliciesPaused": false,
        "flightEnabled": true,
        "eventAuthorityBump": 251,
    });
    (config, fields)
}

fn sample_event() -> (StepEvent, Value) {
    let event = StepEvent {
        policy: key(80),
        step_index: 3,
        price: 97_000,
        notional_before: 1_000_000_000,
        notional_after: 680_000_000,
        base_lots_before: 1_000,
        base_lots_after: 701,
        equity: 70_000_000,
        slot: 2_000_000,
        timestamp: 1_700_000_100,
        tip_paid: 5_000,
        multiplier_before: 1_000,
        multiplier_after: 700,
        flags: 5,
        action: StepAction::StepDown as u8,
        _padding: [0; 5],
    };
    let fields = json!({
        "policy": bs58(&event.policy),
        "stepIndex": "3",
        "price": "97000",
        "notionalBefore": "1000000000",
        "notionalAfter": "680000000",
        "baseLotsBefore": "1000",
        "baseLotsAfter": "701",
        "equity": "70000000",
        "slot": "2000000",
        "timestamp": "1700000100",
        "tipPaid": "5000",
        "multiplierBefore": 1000,
        "multiplierAfter": 700,
        "flags": 5,
        "action": StepAction::StepDown as u8,
    });
    (event, fields)
}

fn errors() -> Value {
    use RamphubError::*;
    let all = [
        ("InvalidInstruction", InvalidInstruction),
        ("InvalidAccountKey", InvalidAccountKey),
        ("InvalidAccountOwner", InvalidAccountOwner),
        ("InvalidAccountData", InvalidAccountData),
        ("MissingSigner", MissingSigner),
        ("NotOwner", NotOwner),
        ("NotAdmin", NotAdmin),
        ("PolicyNotActive", PolicyNotActive),
        ("PolicyNotClosed", PolicyNotClosed),
        ("StalePrice", StalePrice),
        ("NothingToDo", NothingToDo),
        ("AlreadyResizedThisSlot", AlreadyResizedThisSlot),
        ("OrderNotFilled", OrderNotFilled),
        ("InvalidCollateralAccount", InvalidCollateralAccount),
        ("InvalidAmount", InvalidAmount),
        ("NewPoliciesPaused", NewPoliciesPaused),
        ("FeeTooHigh", FeeTooHigh),
        ("InvalidConfig", InvalidConfig),
        ("MathOverflow", MathOverflow),
        ("InvalidSide", InvalidSide),
        ("TipVaultUnderfunded", TipVaultUnderfunded),
        ("PositionStillOpen", PositionStillOpen),
        ("EntryPriceOutOfBounds", EntryPriceOutOfBounds),
        ("VenueUnavailable", VenueUnavailable),
        ("TraderNotReady", TraderNotReady),
        ("InvalidVenueAccounts", InvalidVenueAccounts),
        ("SlippageTooHigh", SlippageTooHigh),
        ("InsufficientLiquidity", InsufficientLiquidity),
        ("MarginExceeded", MarginExceeded),
        ("InvalidEventAuthority", InvalidEventAuthority),
        ("FlightRequired", FlightRequired),
        ("WithdrawalPending", WithdrawalPending),
        ("ChildTraderUnusable", ChildTraderUnusable),
        ("BandNotSupported", BandNotSupported),
        ("InvalidLimitPrice", InvalidLimitPrice),
        ("SafetyMarginTooLow", SafetyMarginTooLow),
        ("PriceUnconfirmed", PriceUnconfirmed),
    ];
    // Every code from 6000 up to the last one is listed exactly once.
    for (index, (_, error)) in all.iter().enumerate() {
        assert_eq!(*error as u32, 6000 + index as u32);
    }
    let mut map = Map::new();
    for (name, error) in all {
        map.insert(name.to_string(), json!(error as u32));
    }
    Value::Object(map)
}

/// A synthetic Phoenix trader account with two positions (and the native
/// SOL extension entry, which is not a position), decoded with the Rise view
/// so the TypeScript reader is checked against it.
fn sample_phoenix_trader() -> Value {
    use phoenix_rise::accounts::discriminants::PhoenixAccount;
    use phoenix_rise::accounts::trader::Trader;
    const HEADER: usize = 224;
    let entries: [(u64, i64); 3] = [(7, -1_234), (0x00FF_FFFF_FF00_0001, 99), (3, 55)];
    let len = HEADER + 16 + 40 * entries.len();
    // u64-backed buffer: the Rise view borrows with alignment requirements.
    let mut words = vec![0u64; len.div_ceil(8)];
    let data: &mut [u8] = bytemuck::cast_slice_mut(&mut words);
    let data = &mut data[..len];
    data[..8].copy_from_slice(&PhoenixAccount::Trader.discriminant());
    data[HEADER..HEADER + 8].copy_from_slice(&(entries.len() as u64).to_le_bytes());
    data[HEADER + 8..HEADER + 16].copy_from_slice(&(entries.len() as u64).to_le_bytes());
    for (i, (asset, lots)) in entries.iter().enumerate() {
        let at = HEADER + 16 + 40 * i;
        data[at..at + 8].copy_from_slice(&asset.to_le_bytes());
        data[at + 8..at + 16].copy_from_slice(&lots.to_le_bytes());
    }
    let trader = Trader::try_from_account_bytes(data).unwrap();
    let positions: Vec<Value> = trader
        .positions()
        .map(|(asset, position)| {
            json!({
                "assetId": asset,
                "baseLots": position.base_lot_position().as_inner().to_string(),
            })
        })
        .collect();
    json!({ "hex": hex(data), "positions": positions })
}

/// Phoenix instructions the TypeScript clients build themselves, encoded by
/// the Rise builders.
fn phoenix_instructions() -> Value {
    use phoenix_rise::ix::flight::{SetOnboarderSignerParams, create_set_onboarder_signer_ix};
    let builder_authority = key(41);
    let signer = key(73);
    let ix = create_set_onboarder_signer_ix(
        SetOnboarderSignerParams::builder()
            .builder_authority(solana_pubkey::Pubkey::new_from_array(builder_authority))
            .signer(solana_pubkey::Pubkey::new_from_array(signer))
            .build()
            .unwrap(),
    )
    .unwrap();
    json!({
        "flightSetOnboarderSigner": {
            "builderAuthority": bs58(&builder_authority),
            "signer": bs58(&signer),
            "programId": ix.program_id.to_string(),
            "dataHex": hex(&ix.data),
            "accounts": ix.accounts.iter().map(|a| json!({
                "address": a.pubkey.to_string(),
                "writable": a.is_writable,
                "signer": a.is_signer,
            })).collect::<Vec<_>>(),
        },
    })
}

/// Phoenix's addresses for production and the beta deployment, from Rise's
/// constants and the PDA seeds Rise documents, so the SDK's copies are
/// checked (D-041).
fn phoenix_addresses() -> Value {
    use phoenix_rise::ix::constants as rise;
    use phoenix_rise::ix::flight::FLIGHT_PROGRAM_ID;
    use solana_pubkey::Pubkey;
    let ours = |key: [u8; 32]| Pubkey::new_from_array(key);
    let pda = |seeds: &[&[u8]], owner: [u8; 32]| {
        Pubkey::find_program_address(seeds, &ours(owner))
            .0
            .to_string()
    };
    let ember = rise::EMBER_PROGRAM_ID.to_bytes();
    let flight = FLIGHT_PROGRAM_ID.to_bytes();
    let deployment = |addresses: rise::PhoenixInstructionAddresses, usdc: [u8; 32]| {
        let program = addresses.program_id.to_bytes();
        json!({
            "phoenixProgram": addresses.program_id.to_string(),
            "logAuthority": addresses.log_authority.to_string(),
            "globalConfig": addresses.global_configuration.to_string(),
            "emberState": pda(&[&program, b"state"], ember),
            "emberVault": pda(&[&program, b"vault"], ember),
            "flightGlobalState": pda(&[&program, b"global_state"], flight),
            "flightTraderOnboardingAuthority":
                pda(&[b"trader_onboarding_authority", &program], flight),
            "usdcMint": ours(usdc).to_string(),
        })
    };
    json!({
        "shared": {
            "hawkeyeProgram": phoenix_rise::ix::HAWKEYE_PROGRAM_ID.to_string(),
            "emberProgram": rise::EMBER_PROGRAM_ID.to_string(),
            "flightProgram": FLIGHT_PROGRAM_ID.to_string(),
            "tokenProgram": rise::SPL_TOKEN_PROGRAM_ID.to_string(),
            "associatedTokenProgram": rise::ASSOCIATED_TOKEN_PROGRAM_ID.to_string(),
        },
        "production": deployment(rise::PROD_PHOENIX_INSTRUCTION_ADDRESSES, rise::USDC_MINT.to_bytes()),
        "beta": deployment(rise::BETA_PHOENIX_INSTRUCTION_ADDRESSES, rise::BETA_USDC_MINT.to_bytes()),
    })
}

fn vectors() -> Value {
    let (policy, policy_fields) = sample_policy();
    let (config, config_fields) = sample_config();
    let (event, event_fields) = sample_event();
    json!({
        "programId": bs58(&ramphub_perp::ID),
        "discriminators": {
            "instruction": {
                "initializeConfig": hex(&instruction::INITIALIZE_CONFIG),
                "updateConfig": hex(&instruction::UPDATE_CONFIG),
                "setAdmin": hex(&instruction::SET_ADMIN),
                "createPolicy": hex(&instruction::CREATE_POLICY),
                "rebalance": hex(&instruction::REBALANCE),
                "updateCurve": hex(&instruction::UPDATE_CURVE),
                "closePolicy": hex(&instruction::CLOSE_POLICY),
                "partialClose": hex(&instruction::PARTIAL_CLOSE),
                "topUpTips": hex(&instruction::TOP_UP_TIPS),
                "withdrawTips": hex(&instruction::WITHDRAW_TIPS),
                "emitEvent": hex(&instruction::EMIT_EVENT),
                "stubInitMarket": hex(&instruction::STUB_INIT_MARKET),
                "stubSetPrice": hex(&instruction::STUB_SET_PRICE),
                "stubSetLiquidity": hex(&instruction::STUB_SET_LIQUIDITY),
                "stubTrigger": hex(&instruction::STUB_TRIGGER),
            },
            "account": {
                "config": hex(&account::CONFIG),
                "policy": hex(&account::POLICY),
                "stubMarket": hex(&account::STUB_MARKET),
                "stubTrader": hex(&account::STUB_TRADER),
            },
            "event": { "step": hex(&event::STEP) },
        },
        "errors": errors(),
        "enums": {
            "stepAction": {
                "Open": StepAction::Open as u8,
                "StepDown": StepAction::StepDown as u8,
                "StepUp": StepAction::StepUp as u8,
                "BandRebalance": StepAction::BandRebalance as u8,
                "PullbackCap": StepAction::PullbackCap as u8,
                "PullbackRelease": StepAction::PullbackRelease as u8,
                "PeakUpdate": StepAction::PeakUpdate as u8,
                "FloorHit": StepAction::FloorHit as u8,
                "TakeProfitHit": StepAction::TakeProfitHit as u8,
                "Close": StepAction::Close as u8,
                "CurveUpdate": StepAction::CurveUpdate as u8,
                "Withdraw": StepAction::Withdraw as u8,
                "LimitPlaced": StepAction::LimitPlaced as u8,
                "PartialClose": StepAction::PartialClose as u8,
            },
            "policyStatus": {
                "Active": ramphub_perp::state::policy::PolicyStatus::Active as u8,
                "Closing": ramphub_perp::state::policy::PolicyStatus::Closing as u8,
                "Closed": ramphub_perp::state::policy::PolicyStatus::Closed as u8,
                "Pending": ramphub_perp::state::policy::PolicyStatus::Pending as u8,
            },
        },
        "limits": {
            "maxSlippageBps": ramphub_perp::instructions::create_policy::MAX_SLIPPAGE_BPS,
            "maxPolicySlippageBps":
                ramphub_perp::instructions::create_policy::MAX_POLICY_SLIPPAGE_BPS,
        },
        "layouts": {
            "policy": {
                "size": std::mem::size_of::<Policy>(),
                "offsets": offsets!(Policy {
                    discriminator, owner, market, parent_trader, child_trader, policy_id,
                    entry_price, stop_price, take_profit_price, pullback_trigger_value,
                    peak_price, tip_lamports, step_counter, last_resize_slot,
                    last_update_slot, created_at, collateral_deposited, position_base_lots,
                    last_equity, last_price, tick_size, checkpoints, start_multiplier,
                    effective_multiplier, pullback_multiplier, asset_id, max_multiplier,
                    recovery_buffer_bps, band_bps, safety_margin_bps, max_slippage_bps,
                    maintenance_factor_bps, version, bump, authority_bump, tip_vault_bump,
                    status, side, checkpoint_count, latched_level, armed, pullback_active,
                    pullback_enabled, pullback_trigger_kind, base_lot_decimals, up_level, up_max,
                }),
                "sampleHex": hex(bytemuck::bytes_of(&policy)),
                "sample": policy_fields,
            },
            "config": {
                "size": std::mem::size_of::<Config>(),
                "offsets": offsets!(Config {
                    discriminator, admin, flight_builder_authority,
                    flight_builder_trader_account, max_price_age_slots, flight_fee_bps,
                    version, bump, new_policies_paused, flight_enabled, event_authority_bump,
                }),
                "sampleHex": hex(bytemuck::bytes_of(&config)),
                "sample": config_fields,
            },
            "stepEvent": {
                "size": std::mem::size_of::<StepEvent>(),
                "offsets": offsets!(StepEvent {
                    policy, step_index, price, notional_before, notional_after,
                    base_lots_before, base_lots_after, equity, slot, timestamp, tip_paid,
                    multiplier_before, multiplier_after, flags, action,
                }),
                "sampleHex": hex(bytemuck::bytes_of(&event)),
                "sample": event_fields,
            },
        },
        "params": params(),
        "phoenixTrader": sample_phoenix_trader(),
        "phoenixInstructions": phoenix_instructions(),
        "phoenixAddresses": phoenix_addresses(),
    })
}

#[test]
fn program_codec_vectors_are_current() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../test-vectors/program-codec.json");
    let generated = serde_json::to_string_pretty(&vectors()).unwrap() + "\n";
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &generated).unwrap();
        return;
    }
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        current == generated,
        "{} is out of date; run UPDATE_VECTORS=1 cargo test -p ramphub-perp --test codec_vectors",
        path.display()
    );
}
