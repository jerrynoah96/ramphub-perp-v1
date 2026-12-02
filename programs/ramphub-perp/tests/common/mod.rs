//! LiteSVM harness for the `stub-venue` build of the program.
//!
//! Build the program first: `scripts/test-program.sh` (or
//! `cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml
//! --features stub-venue --sbf-out-dir target/deploy-stub`).

#![allow(dead_code, clippy::result_large_err)]

use std::path::PathBuf;

use borsh::BorshSerialize;
use litesvm::LiteSVM;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use ramphub_perp::discriminator::{event, instruction};
use ramphub_perp::events::StepEvent;
use ramphub_perp::params::{
    CheckpointParam, ClosePolicyParams, CreatePolicyParams, CurveSettings, InitializeConfigParams,
    PullbackParam, RebalanceParams, TopUpTipsParams, UpdateConfigParams, UpdateCurveParams,
};
use ramphub_perp::state::config::Config;
use ramphub_perp::state::policy::Policy;
use ramphub_perp::venue::VenueParams;
use ramphub_perp::venue::stub::{
    STUB_MARKET_SEED, STUB_TRADER_SEED, STUB_VAULT_SEED, StubInitMarketParams, StubMarket,
    StubSetLiquidityParams, StubSetPriceParams, StubTrader,
};
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub const PROGRAM_ID: Pubkey = Pubkey::new_from_array(ramphub_perp::ID);
pub const TOKEN_PROGRAM: Pubkey =
    solana_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const SYSTEM_PROGRAM: Pubkey = solana_pubkey::pubkey!("11111111111111111111111111111111");
pub const BPF_LOADER_UPGRADEABLE: Pubkey =
    solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");

/// One USDC in quote lots (atoms).
pub const USDC: u64 = 1_000_000;
/// Stub market used by most tests: 1 tick = $0.01, 1 base lot = 0.01 units,
/// so at a price of $100 one lot costs $1 (1_000_000 quote lots).
pub const TICK_SIZE: u64 = 100;
pub const MARKET_ID: u64 = 1;

/// Price in ticks for a USD price with up to two decimals.
pub fn ticks(usd: f64) -> u64 {
    (usd * 100.0).round() as u64
}

pub fn program_so_path() -> PathBuf {
    if let Ok(path) = std::env::var("RAMPHUB_STUB_SO") {
        return PathBuf::from(path);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/deploy-stub/ramphub_perp.so")
}

pub fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &PROGRAM_ID).0
}

pub fn config_address() -> Pubkey {
    pda(&[b"config"])
}

pub fn event_authority() -> Pubkey {
    pda(&[b"__event_authority"])
}

pub fn policy_address(owner: &Pubkey, policy_id: u64) -> Pubkey {
    pda(&[b"policy", owner.as_ref(), &policy_id.to_le_bytes()])
}

pub fn authority_address(policy: &Pubkey) -> Pubkey {
    pda(&[b"authority", policy.as_ref()])
}

pub fn tip_vault_address(policy: &Pubkey) -> Pubkey {
    pda(&[b"tip_vault", policy.as_ref()])
}

pub fn stub_market_address(market_id: u64) -> Pubkey {
    pda(&[STUB_MARKET_SEED, &market_id.to_le_bytes()])
}

pub fn stub_vault_authority(market: &Pubkey) -> Pubkey {
    pda(&[STUB_VAULT_SEED, market.as_ref()])
}

pub fn stub_trader_address(authority: &Pubkey) -> Pubkey {
    pda(&[STUB_TRADER_SEED, authority.as_ref()])
}

pub fn ix_data<P: BorshSerialize>(tag: [u8; 8], params: &P) -> Vec<u8> {
    let mut data = tag.to_vec();
    data.extend(borsh::to_vec(params).expect("serialize params"));
    data
}

/// SPL mint account bytes (82 bytes).
pub fn mint_data(authority: &Pubkey, decimals: u8, supply: u64) -> Vec<u8> {
    let mut data = vec![0u8; 82];
    data[0..4].copy_from_slice(&1u32.to_le_bytes());
    data[4..36].copy_from_slice(authority.as_ref());
    data[36..44].copy_from_slice(&supply.to_le_bytes());
    data[44] = decimals;
    data[45] = 1;
    data
}

/// SPL token account bytes (165 bytes).
pub fn token_account_data(mint: &Pubkey, owner: &Pubkey, amount: u64) -> Vec<u8> {
    let mut data = vec![0u8; 165];
    data[0..32].copy_from_slice(mint.as_ref());
    data[32..64].copy_from_slice(owner.as_ref());
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1; // initialized
    data
}

#[derive(Clone, Copy, Debug)]
pub struct MarketConfig {
    pub mark_price: u64,
    pub max_multiplier: u32,
    pub maintenance_factor_bps: u16,
    pub fee_ppm: u32,
}

impl Default for MarketConfig {
    fn default() -> Self {
        Self {
            mark_price: ticks(100.0),
            max_multiplier: 2_000,
            maintenance_factor_bps: 0,
            fee_ppm: 0,
        }
    }
}

pub struct Harness {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub usdc_mint: Pubkey,
    pub market: Pubkey,
    pub vault: Pubkey,
    pub vault_authority: Pubkey,
}

pub struct Owner {
    pub keypair: Keypair,
    pub usdc: Pubkey,
}

impl Owner {
    pub fn pubkey(&self) -> Pubkey {
        self.keypair.pubkey()
    }
}

/// Addresses of one policy.
#[derive(Clone, Copy, Debug)]
pub struct PolicyKeys {
    pub policy: Pubkey,
    pub authority: Pubkey,
    pub tip_vault: Pubkey,
    pub trader: Pubkey,
}

impl PolicyKeys {
    pub fn new(owner: &Pubkey, policy_id: u64) -> Self {
        let policy = policy_address(owner, policy_id);
        let authority = authority_address(&policy);
        Self {
            policy,
            authority,
            tip_vault: tip_vault_address(&policy),
            trader: stub_trader_address(&authority),
        }
    }
}

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

impl Harness {
    pub fn new(config: MarketConfig) -> Self {
        let mut harness = Self::bare();
        harness
            .send(&[harness.initialize_config_ix(25)], &[])
            .expect("initialize config");
        harness
            .send(&[harness.init_market_ix(config)], &[])
            .expect("init stub market");
        harness
    }

    /// Program loaded and upgrade authority set, but no config or market.
    pub fn bare() -> Self {
        let mut svm = LiteSVM::new();
        let path = program_so_path();
        let so = std::fs::read(&path).unwrap_or_else(|_| {
            panic!(
                "missing {}; build it with scripts/test-program.sh",
                path.display()
            )
        });
        svm.add_program(PROGRAM_ID, &so).expect("load program");
        svm.warp_to_slot(100);

        let admin = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();

        // Make `admin` the upgrade authority, as after a real deployment.
        let (program_data, _) =
            Pubkey::find_program_address(&[PROGRAM_ID.as_ref()], &BPF_LOADER_UPGRADEABLE);
        let mut account = svm.get_account(&program_data).expect("programdata");
        account.data[12] = 1;
        account.data[13..45].copy_from_slice(admin.pubkey().as_ref());
        svm.set_account(program_data, account).unwrap();

        let usdc_mint = Pubkey::new_unique();
        set_token_owned(&mut svm, usdc_mint, mint_data(&admin.pubkey(), 6, 0));

        let market = stub_market_address(MARKET_ID);
        let vault_authority = stub_vault_authority(&market);
        let vault = Pubkey::new_unique();
        // Exchange liquidity so profitable traders can be paid out.
        set_token_owned(
            &mut svm,
            vault,
            token_account_data(&usdc_mint, &vault_authority, 1_000_000 * USDC),
        );

        Self {
            svm,
            admin,
            usdc_mint,
            market,
            vault,
            vault_authority,
        }
    }

    pub fn slot(&self) -> u64 {
        self.svm.get_sysvar::<solana_clock_like::Clock>().slot
    }

    pub fn advance_slots(&mut self, slots: u64) {
        let slot = self.slot() + slots;
        self.svm.warp_to_slot(slot);
    }

    /// Sign with the admin plus `signers`; the first extra signer pays.
    pub fn send(&mut self, instructions: &[Instruction], signers: &[&Keypair]) -> TxResult {
        self.svm.expire_blockhash();
        let payer = signers.first().copied().unwrap_or(&self.admin);
        let mut all: Vec<&Keypair> = vec![payer];
        for signer in signers.iter().copied().chain(std::iter::once(&self.admin)) {
            if !all.iter().any(|k| k.pubkey() == signer.pubkey()) {
                let needed = instructions.iter().any(|ix| {
                    ix.accounts
                        .iter()
                        .any(|meta| meta.is_signer && meta.pubkey == signer.pubkey())
                });
                if needed {
                    all.push(signer);
                }
            }
        }
        let tx = Transaction::new_signed_with_payer(
            instructions,
            Some(&payer.pubkey()),
            &all,
            self.svm.latest_blockhash(),
        );
        self.svm.send_transaction(tx)
    }

    pub fn new_owner(&mut self, usdc_amount: u64) -> Owner {
        let keypair = Keypair::new();
        self.svm.airdrop(&keypair.pubkey(), 10_000_000_000).unwrap();
        let usdc = Pubkey::new_unique();
        set_token_owned(
            &mut self.svm,
            usdc,
            token_account_data(&self.usdc_mint, &keypair.pubkey(), usdc_amount),
        );
        Owner { keypair, usdc }
    }

    pub fn funded_signer(&mut self) -> Keypair {
        let keypair = Keypair::new();
        self.svm.airdrop(&keypair.pubkey(), 10_000_000_000).unwrap();
        keypair
    }

    pub fn token_balance(&self, account: &Pubkey) -> u64 {
        let data = self.svm.get_account(account).expect("token account").data;
        u64::from_le_bytes(data[64..72].try_into().unwrap())
    }

    pub fn lamports(&self, account: &Pubkey) -> u64 {
        self.svm
            .get_account(account)
            .map(|a| a.lamports)
            .unwrap_or(0)
    }

    pub fn config(&self) -> Config {
        read_pod(&self.svm, &config_address())
    }

    pub fn policy(&self, policy: &Pubkey) -> Policy {
        read_pod(&self.svm, policy)
    }

    pub fn stub_market(&self) -> StubMarket {
        read_pod(&self.svm, &self.market)
    }

    pub fn stub_trader(&self, trader: &Pubkey) -> StubTrader {
        read_pod(&self.svm, trader)
    }

    // ------------------------------------------------------------------
    // Instruction builders
    // ------------------------------------------------------------------

    pub fn initialize_config_ix(&self, max_price_age_slots: u64) -> Instruction {
        let (program_data, _) =
            Pubkey::find_program_address(&[PROGRAM_ID.as_ref()], &BPF_LOADER_UPGRADEABLE);
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(self.admin.pubkey(), true),
                AccountMeta::new(config_address(), false),
                AccountMeta::new_readonly(program_data, false),
                AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            ],
            data: ix_data(
                instruction::INITIALIZE_CONFIG,
                &InitializeConfigParams {
                    max_price_age_slots,
                    flight_fee_bps: 0,
                    flight_enabled: false,
                    flight_builder_authority: [0; 32],
                    flight_builder_trader_account: [0; 32],
                },
            ),
        }
    }

    pub fn update_config_ix(&self, signer: &Pubkey, params: UpdateConfigParams) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(*signer, true),
                AccountMeta::new(config_address(), false),
            ],
            data: ix_data(instruction::UPDATE_CONFIG, &params),
        }
    }

    pub fn init_market_ix(&self, config: MarketConfig) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(self.admin.pubkey(), true),
                AccountMeta::new(self.market, false),
                AccountMeta::new_readonly(self.vault, false),
                AccountMeta::new_readonly(self.usdc_mint, false),
                AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            ],
            data: ix_data(
                instruction::STUB_INIT_MARKET,
                &StubInitMarketParams {
                    market_id: MARKET_ID,
                    mark_price: config.mark_price,
                    tick_size: TICK_SIZE,
                    base_lot_decimals: 2,
                    max_multiplier: config.max_multiplier,
                    maintenance_factor_bps: config.maintenance_factor_bps,
                    fee_ppm: config.fee_ppm,
                    asset_id: 0,
                    liquidity_cap_lots: 0,
                },
            ),
        }
    }

    pub fn set_price_ix(&self, mark_price: u64, price_slot: Option<u64>) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(self.admin.pubkey(), true),
                AccountMeta::new(self.market, false),
            ],
            data: ix_data(
                instruction::STUB_SET_PRICE,
                &StubSetPriceParams {
                    mark_price,
                    price_slot,
                },
            ),
        }
    }

    /// Move the mark price (recorded at the current slot).
    pub fn set_price(&mut self, mark_price: u64) {
        let ix = self.set_price_ix(mark_price, None);
        self.send(&[ix], &[]).expect("set price");
    }

    pub fn set_liquidity(&mut self, liquidity_cap_lots: u64) {
        let ix = Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(self.admin.pubkey(), true),
                AccountMeta::new(self.market, false),
            ],
            data: ix_data(
                instruction::STUB_SET_LIQUIDITY,
                &StubSetLiquidityParams { liquidity_cap_lots },
            ),
        };
        self.send(&[ix], &[]).expect("set liquidity");
    }

    pub fn trigger_ix(&self, caller: &Pubkey, keys: &PolicyKeys) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(*caller, true),
                AccountMeta::new_readonly(self.market, false),
                AccountMeta::new(keys.trader, false),
            ],
            data: instruction::STUB_TRIGGER.to_vec(),
        }
    }

    fn funding_tail(&self, keys: &PolicyKeys) -> Vec<AccountMeta> {
        vec![
            AccountMeta::new(self.market, false),
            AccountMeta::new(keys.trader, false),
            AccountMeta::new(self.vault, false),
            AccountMeta::new_readonly(self.vault_authority, false),
        ]
    }

    fn trading_tail(&self, keys: &PolicyKeys) -> Vec<AccountMeta> {
        vec![
            AccountMeta::new(self.market, false),
            AccountMeta::new(keys.trader, false),
        ]
    }

    pub fn create_policy_ix(
        &self,
        owner: &Pubkey,
        owner_usdc: &Pubkey,
        params: &CreatePolicyParams,
    ) -> Instruction {
        let keys = PolicyKeys::new(owner, params.policy_id);
        let mut accounts = vec![
            AccountMeta::new(*owner, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(keys.tip_vault, false),
            AccountMeta::new(*owner_usdc, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.funding_tail(&keys));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(instruction::CREATE_POLICY, params),
        }
    }

    pub fn rebalance_ix(&self, caller: &Pubkey, keys: &PolicyKeys) -> Instruction {
        self.rebalance_ix_mode(caller, keys, false)
    }

    /// `rebalance` with `record_only` (REVIEW.md L-4).
    pub fn record_ix(&self, caller: &Pubkey, keys: &PolicyKeys) -> Instruction {
        self.rebalance_ix_mode(caller, keys, true)
    }

    fn rebalance_ix_mode(
        &self,
        caller: &Pubkey,
        keys: &PolicyKeys,
        record_only: bool,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(*caller, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(keys.tip_vault, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.trading_tail(keys));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(
                instruction::REBALANCE,
                &RebalanceParams {
                    venue: VenueParams::default(),
                    record_only,
                },
            ),
        }
    }

    pub fn update_curve_ix(
        &self,
        owner: &Pubkey,
        keys: &PolicyKeys,
        params: &UpdateCurveParams,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(*owner, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.trading_tail(keys));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(instruction::UPDATE_CURVE, params),
        }
    }

    /// `partial_close` sending to `destination` (D-053).
    pub fn partial_close_ix(
        &self,
        signer: &Pubkey,
        keys: &PolicyKeys,
        destination: &Pubkey,
        share_bps: u16,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.funding_tail(keys));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(
                instruction::PARTIAL_CLOSE,
                &ramphub_perp::params::PartialCloseParams {
                    share_bps,
                    max_slippage_bps: 100,
                    venue: VenueParams::default(),
                },
            ),
        }
    }

    pub fn close_policy_ix(
        &self,
        signer: &Pubkey,
        keys: &PolicyKeys,
        destination: &Pubkey,
        max_slippage_bps: u16,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.funding_tail(keys));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(
                instruction::CLOSE_POLICY,
                &ClosePolicyParams {
                    max_slippage_bps,
                    venue: VenueParams::default(),
                },
            ),
        }
    }

    pub fn top_up_tips_ix(&self, funder: &Pubkey, keys: &PolicyKeys, amount: u64) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(*funder, true),
                AccountMeta::new_readonly(keys.policy, false),
                AccountMeta::new(keys.tip_vault, false),
                AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            ],
            data: ix_data(instruction::TOP_UP_TIPS, &TopUpTipsParams { amount }),
        }
    }

    pub fn withdraw_tips_ix(&self, signer: &Pubkey, keys: &PolicyKeys) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(*signer, true),
                AccountMeta::new_readonly(keys.policy, false),
                AccountMeta::new(keys.tip_vault, false),
                AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
            ],
            data: instruction::WITHDRAW_TIPS.to_vec(),
        }
    }

    /// Create a policy and return its keys, panicking with logs on failure.
    pub fn open(&mut self, owner: &Owner, params: &CreatePolicyParams) -> PolicyKeys {
        let ix = self.create_policy_ix(&owner.pubkey(), &owner.usdc, params);
        if let Err(error) = self.send(&[ix], &[&owner.keypair]) {
            panic!(
                "create_policy failed: {:?}\n{}",
                error.err,
                error.meta.logs.join("\n")
            );
        }
        PolicyKeys::new(&owner.pubkey(), params.policy_id)
    }

    pub fn rebalance(&mut self, caller: &Keypair, keys: &PolicyKeys) -> TxResult {
        let ix = self.rebalance_ix(&caller.pubkey(), keys);
        self.send(&[ix], &[caller])
    }
}

fn set_token_owned(svm: &mut LiteSVM, address: Pubkey, data: Vec<u8>) {
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(
        address,
        Account {
            lamports,
            data,
            owner: TOKEN_PROGRAM,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
}

pub fn read_pod<T: bytemuck::Pod>(svm: &LiteSVM, address: &Pubkey) -> T {
    let account = svm.get_account(address).expect("account exists");
    *bytemuck::from_bytes::<T>(&account.data)
}

/// Fixture-style curve settings (prices in USD).
pub fn fixture_curve() -> CurveSettings {
    CurveSettings {
        side: 0,
        start_multiplier: 1000,
        stop_price: ticks(90.0),
        take_profit_price: ticks(110.0),
        checkpoints: vec![
            CheckpointParam {
                price: ticks(97.0),
                multiplier: 700,
            },
            CheckpointParam {
                price: ticks(95.0),
                multiplier: 500,
            },
            CheckpointParam {
                price: ticks(92.0),
                multiplier: 300,
            },
            CheckpointParam {
                price: ticks(103.0),
                multiplier: 1200,
            },
            CheckpointParam {
                price: ticks(106.0),
                multiplier: 1500,
            },
        ],
        recovery_buffer_bps: 0,
        band_bps: 0,
        safety_margin_bps: 200,
        pullback: None,
    }
}

pub fn pullback(trigger_usd: f64, multiplier: u32) -> PullbackParam {
    PullbackParam {
        trigger_kind: 1,
        trigger_value: ticks(trigger_usd),
        multiplier,
    }
}

pub fn create_params(policy_id: u64, collateral: u64, curve: CurveSettings) -> CreatePolicyParams {
    CreatePolicyParams {
        policy_id,
        collateral,
        curve,
        max_slippage_bps: 100,
        tip_lamports: 5_000,
        tip_deposit: 100_000_000,
        min_entry_price: 0,
        max_entry_price: 0,
        venue: VenueParams::default(),
        child_subaccount: 1,
        limit_price: 0,
    }
}

/// Program custom error code of a failed transaction.
pub fn custom_error(result: &TxResult) -> Option<u32> {
    use solana_instruction::error::InstructionError;
    use solana_transaction_error::TransactionError;
    match result {
        Err(failure) => match &failure.err {
            TransactionError::InstructionError(_, InstructionError::Custom(code)) => Some(*code),
            _ => None,
        },
        Ok(_) => None,
    }
}

pub fn expect_error(result: TxResult, code: u32) {
    match &result {
        Ok(meta) => panic!(
            "expected error {code}, got success\n{}",
            meta.logs.join("\n")
        ),
        Err(failure) => assert_eq!(
            custom_error(&result),
            Some(code),
            "unexpected error {:?}\n{}",
            failure.err,
            failure.meta.logs.join("\n")
        ),
    }
}

pub fn expect_ok(result: TxResult) -> TransactionMetadata {
    match result {
        Ok(meta) => meta,
        Err(failure) => panic!(
            "transaction failed: {:?}\n{}",
            failure.err,
            failure.meta.logs.join("\n")
        ),
    }
}

/// Step events recorded through the program's self-CPI.
pub fn step_events(meta: &TransactionMetadata) -> Vec<StepEvent> {
    let mut events = Vec::new();
    for group in &meta.inner_instructions {
        for inner in group {
            let data = &inner.instruction.data;
            if data.len() == 16 + std::mem::size_of::<StepEvent>()
                && data[..8] == instruction::EMIT_EVENT
                && data[8..16] == event::STEP
            {
                events.push(*bytemuck::from_bytes::<StepEvent>(&data[16..]));
            }
        }
    }
    events
}

/// Minimal Clock layout for `get_sysvar` (the full type lives in
/// `solana-clock`, which LiteSVM re-exports through its dependencies).
pub mod solana_clock_like {
    pub use solana_clock::Clock;
}
