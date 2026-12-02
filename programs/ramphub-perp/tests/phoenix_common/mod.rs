//! LiteSVM harness for the Phoenix build of the program, on top of the Rise
//! localnet fixture (`phoenix-rise-litesvm-test`): fake USDC, Ember, Phoenix
//! Eternal and Hawkeye with BTC/ETH/SOL markets, oracle and spline owners and
//! a maker.
//!
//! The Phoenix, Ember and Hawkeye binaries are not redistributed. Provide them
//! with `PHOENIX_MAINNET_BPF_PROGRAMS=1 PHOENIX_MAINNET_RPC_URL=<rpc>` (the
//! fixture dumps and caches them) or the `RISE_SDK_LOCALNET_*_SO` variables;
//! see `scripts/test-integration.sh`. Without them every test prints a skip
//! notice and passes, unless `RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1`.
//!
//! The permission, ping and execute helpers for conditional orders follow the
//! Rise SDK localnet tests (`rise/rust/sdk/tests/sdk_localnet_fixture_tests.rs`,
//! MIT licensed).

#![allow(dead_code, clippy::result_large_err)]

use std::path::PathBuf;

use borsh::BorshSerialize;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use phoenix_rise::accounts::conditional_orders::{ConditionalOrder, ConditionalOrders};
use phoenix_rise::accounts::trader::Trader;
use phoenix_rise::ix::HAWKEYE_PROGRAM_ID;
use phoenix_rise::ix::constants::{
    EMBER_PROGRAM_ID, PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID,
    SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, compute_discriminant, get_associated_token_address,
    get_permission_address,
};
use phoenix_rise::ix::create_ata::create_associated_token_account_idempotent_ix;
use phoenix_rise::ix::flight::{
    FLIGHT_PROGRAM_ID, get_flight_builder_state_address, get_flight_global_state_address,
};
use phoenix_rise::ix::hawkeye::{
    HawkeyeTraderViewAccounts, ViewMarginReturn, create_hawkeye_view_margin_ix,
    decode_hawkeye_return,
};
use phoenix_rise::ix::types::Direction;
use phoenix_rise_litesvm_test::{
    FixtureMarket, SdkLocalnetContext, SdkLocalnetProgram, decode_fixture_instruction,
    default_sdk_localnet_fixture, find_sdk_localnet_program_paths, mainnet_bpf_programs_enabled,
    parse_pubkey, parse_pubkeys, sdk_localnet_vm_required,
};
use ramphub_perp::discriminator::{event, instruction};
use ramphub_perp::events::StepEvent;
use ramphub_perp::params::UpdateConfigParams;
use ramphub_perp::params::{
    CheckpointParam, ClosePolicyParams, CreatePolicyParams, CurveSettings, InitializeConfigParams,
    RebalanceParams,
};
use ramphub_perp::state::policy::Policy;
use ramphub_perp::venue::VenueParams;
use ramphub_perp::venue::phoenix::{
    ASSOCIATED_TOKEN_PROGRAM_ID, CHILD_SUBACCOUNT_INDEX, CONDITIONAL_ORDERS_SEED,
    ONBOARD_DELEGATED, ONBOARD_NONE, PARENT_SUBACCOUNT_INDEX, TRADER_SEED,
};
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

pub const PROGRAM_ID: Pubkey = Pubkey::new_from_array(ramphub_perp::ID);
pub const BPF_LOADER_UPGRADEABLE: Pubkey =
    solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
pub const COMPUTE_BUDGET_PROGRAM: Pubkey =
    solana_pubkey::pubkey!("ComputeBudget111111111111111111111111111111");
pub const USDC: u64 = 1_000_000;
/// Permission bit that lets a signer execute conditional orders (Rise tests).
const STOP_LOSS_PERMISSION: u64 = 1 << 2;
const ADMIN_SEED: &str = "ramphub-admin";
const EXECUTOR_SEED: &str = "stop-loss-executor";

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

pub fn program_so_path() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("RAMPHUB_PERP_SO") {
        return Some(PathBuf::from(path));
    }
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/deploy/ramphub_perp.so");
    path.exists().then_some(path)
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &PROGRAM_ID).0
}

pub fn config_address() -> Pubkey {
    pda(&[b"config"])
}

pub fn event_authority() -> Pubkey {
    pda(&[b"__event_authority"])
}

pub fn phoenix_trader(authority: &Pubkey, subaccount_index: u8) -> Pubkey {
    let schema = [PARENT_SUBACCOUNT_INDEX, subaccount_index];
    Pubkey::find_program_address(
        &[TRADER_SEED, authority.as_ref(), &schema],
        &PHOENIX_PROGRAM_ID,
    )
    .0
}

pub fn conditional_orders_address(trader: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[CONDITIONAL_ORDERS_SEED, trader.as_ref()],
        &PHOENIX_PROGRAM_ID,
    )
    .0
}

pub fn onboarder_address() -> Pubkey {
    pda(&[b"onboarder"])
}

pub fn ix_data<P: BorshSerialize>(tag: [u8; 8], params: &P) -> Vec<u8> {
    let mut data = tag.to_vec();
    data.extend(borsh::to_vec(params).expect("serialize params"));
    data
}

fn compute_budget(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET_PROGRAM,
        accounts: vec![],
        data,
    }
}

/// Every account of one policy.
#[derive(Clone, Copy, Debug)]
pub struct PolicyKeys {
    pub owner: Pubkey,
    pub owner_seed: &'static str,
    pub owner_usdc: Pubkey,
    pub policy: Pubkey,
    pub authority: Pubkey,
    pub tip_vault: Pubkey,
    pub parent_trader: Pubkey,
    pub child_trader: Pubkey,
    pub conditional_orders: Pubkey,
    pub authority_usdc: Pubkey,
    pub authority_phoenix: Pubkey,
}

pub struct PhoenixHarness {
    pub ctx: SdkLocalnetContext,
    pub market: FixtureMarket,
    pub symbol: &'static str,
    pub quote_decimals: u8,
    /// Flight builder `(authority, trader account)` once Flight is enabled;
    /// tails then carry the Flight accounts by default.
    pub builder: Option<(Pubkey, Pubkey)>,
}

impl PhoenixHarness {
    /// Load the fixture plus the program, or `None` (test skipped) when the
    /// protocol or program binaries are missing.
    pub fn setup(symbol: &'static str) -> Option<Self> {
        let Some(program_paths) = find_sdk_localnet_program_paths() else {
            return skip("Phoenix/Ember SBF artifacts are missing");
        };
        if program_paths.hawkeye.is_none() && !mainnet_bpf_programs_enabled() {
            return skip("the Hawkeye SBF artifact is missing");
        }
        let Some(program) = program_so_path() else {
            return skip("target/deploy/ramphub_perp.so is missing (cargo-build-sbf)");
        };
        let fixture = default_sdk_localnet_fixture().expect("fixture should deserialize");
        let mut ctx = SdkLocalnetContext::new_with_programs(
            fixture,
            program_paths,
            [SdkLocalnetProgram::new(PROGRAM_ID, program)],
        );
        ctx.execute_setup();
        gate_exchange(&mut ctx);
        ctx.svm.warp_to_slot(200);
        let quote_decimals = ctx.fixture_mint("fakeUsdc").decimals;
        let market = ctx.market(symbol);
        let mut harness = Self {
            ctx,
            market,
            symbol,
            quote_decimals,
            builder: None,
        };
        harness.prime_market();
        harness.initialize_config();
        Some(harness)
    }

    pub fn prime_market(&mut self) {
        self.ctx.send_fixture_transaction("oracleSetPrices");
        self.ctx.send_fixture_transaction("splineUpdatePrices");
        self.ctx.send_fixture_transaction("orderbookPlaceLevels");
    }

    fn initialize_config(&mut self) {
        let admin = self.ctx.add_signer(ADMIN_SEED, 100_000_000_000);
        // Make the admin the upgrade authority, as after a real deployment.
        let (program_data, _) =
            Pubkey::find_program_address(&[PROGRAM_ID.as_ref()], &BPF_LOADER_UPGRADEABLE);
        let mut account = self
            .ctx
            .svm
            .get_account(&program_data)
            .expect("programdata");
        account.data[12] = 1;
        account.data[13..45].copy_from_slice(admin.as_ref());
        self.ctx.svm.set_account(program_data, account).unwrap();
        let ix = Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(admin, true),
                AccountMeta::new(config_address(), false),
                AccountMeta::new_readonly(program_data, false),
                AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            ],
            data: ix_data(
                instruction::INITIALIZE_CONFIG,
                &InitializeConfigParams {
                    max_price_age_slots: 25,
                    flight_fee_bps: 0,
                    flight_enabled: false,
                    flight_builder_authority: [0; 32],
                    flight_builder_trader_account: [0; 32],
                },
            ),
        };
        expect_ok(self.send(vec![ix], ADMIN_SEED));
    }

    // ------------------------------------------------------------------
    // Fixture helpers
    // ------------------------------------------------------------------

    pub fn send(&mut self, instructions: Vec<Instruction>, payer_seed: &str) -> TxResult {
        let mut all = vec![compute_budget(1_400_000)];
        all.extend(instructions);
        self.ctx
            .try_send_instructions_with_metadata(all, payer_seed)
    }

    pub fn ticks(&self, usd: f64) -> u64 {
        self.market.price_usd_to_ticks(usd, self.quote_decimals)
    }

    pub fn slot(&self) -> u64 {
        self.ctx.svm.get_sysvar::<solana_clock::Clock>().slot
    }

    pub fn advance_slots(&mut self, slots: u64) {
        let slot = self.slot() + slots;
        self.ctx.svm.warp_to_slot(slot);
    }

    /// Move the oracle mark/spot price and the spline mid to `usd` in a new
    /// slot.
    pub fn move_price(&mut self, usd: f64) {
        self.advance_slots(1);
        self.ctx.move_market_price_usd(self.symbol, usd);
    }

    /// A fixture setup instruction, for tests that send it with changes.
    pub fn fixture_ix_pub(&self, transaction: &str, name: &str) -> Instruction {
        self.fixture_ix(transaction, name)
    }

    fn fixture_ix(&self, transaction: &str, name: &str) -> Instruction {
        let tx = self
            .ctx
            .fixture
            .setup_transactions
            .iter()
            .find(|tx| tx.name == transaction)
            .unwrap_or_else(|| panic!("missing fixture transaction {transaction}"));
        let ix = tx
            .instructions
            .iter()
            .find(|ix| ix.name == name)
            .unwrap_or_else(|| panic!("missing fixture instruction {name}"));
        decode_fixture_instruction(ix).expect("fixture instruction decodes")
    }

    /// Replace the fixture maker's resting orders on this market with bids
    /// at `(usd, base units)` levels (Rise multi-limit-order builder).
    pub fn place_maker_bids(&mut self, levels: &[(f64, f64)]) {
        self.place_maker_levels(levels, &[]);
    }

    /// The maker quotes `units` a cent either side of `usd`.
    pub fn quote_around(&mut self, usd: f64, units: f64) {
        self.place_maker_levels(&[(usd - 0.01, units)], &[(usd + 0.01, units)]);
    }

    /// Replace the fixture maker's resting orders on this market with these
    /// `(usd, base units)` bids and asks (Rise multi-limit-order builder).
    pub fn place_maker_levels(&mut self, bid_levels: &[(f64, f64)], ask_levels: &[(f64, f64)]) {
        use phoenix_rise::ix::cancel_orders::{CancelAllParams, create_cancel_all_ix};
        use phoenix_rise::ix::multi_limit_order::{
            MultiLimitOrderParams, create_place_multi_limit_order_ix,
        };
        use phoenix_rise::ix::order_packet::CondensedOrder;
        let maker = self.ctx.actor("orderbookTrader");
        let authority = parse_pubkey(&maker.pubkey).unwrap();
        let trader = parse_pubkey(&maker.trader_account).unwrap();
        let (gti, atb) = self.arenas();
        let perp_asset_map = self.address(&self.ctx.fixture.addresses.perp_asset_map);
        let spline = self.address(&self.market.spline);
        let lots_per_unit = 10f64.powi(self.market.base_lot_decimals as i32);
        let orders = |levels: &[(f64, f64)]| -> Vec<CondensedOrder> {
            levels
                .iter()
                .map(|&(usd, units)| CondensedOrder {
                    price_in_ticks: self.ticks(usd),
                    size_in_base_lots: (units * lots_per_unit) as u64,
                    last_valid_slot: None,
                })
                .collect()
        };
        let cancel: Instruction = create_cancel_all_ix(
            CancelAllParams::builder()
                .trader(authority)
                .trader_account(trader)
                .perp_asset_map(perp_asset_map)
                .orderbook(self.orderbook())
                .spline_collection(spline)
                .global_trader_index(gti.clone())
                .active_trader_buffer(atb.clone())
                .build()
                .unwrap(),
        )
        .unwrap()
        .into();
        let place: Instruction = create_place_multi_limit_order_ix(
            MultiLimitOrderParams::builder()
                .trader(authority)
                .trader_account(trader)
                .perp_asset_map(perp_asset_map)
                .orderbook(self.orderbook())
                .spline_collection(spline)
                .global_trader_index(gti)
                .active_trader_buffer(atb)
                .bids(orders(bid_levels))
                .asks(orders(ask_levels))
                .symbol(self.symbol)
                .build()
                .unwrap(),
        )
        .unwrap()
        .into();
        expect_ok(self.send(vec![cancel, place], &maker.seed));
    }

    pub fn arenas(&self) -> (Vec<Pubkey>, Vec<Pubkey>) {
        let addresses = &self.ctx.fixture.addresses;
        (
            parse_pubkeys(&addresses.global_trader_index),
            parse_pubkeys(&addresses.active_trader_buffer),
        )
    }

    pub fn venue_params(&self) -> VenueParams {
        let (gti, atb) = self.arenas();
        VenueParams {
            global_trader_index_count: gti.len() as u8,
            active_trader_buffer_count: atb.len() as u8,
            flight: self.builder.is_some(),
            onboarding: ONBOARD_NONE,
        }
    }

    fn address(&self, value: &str) -> Pubkey {
        parse_pubkey(value).expect("fixture address")
    }

    pub fn orderbook(&self) -> Pubkey {
        self.address(&self.market.orderbook)
    }

    // ------------------------------------------------------------------
    // Flight and onboarding permissions
    // ------------------------------------------------------------------

    /// Register fixture actor `builder` as a Flight builder (registered fee
    /// `registered_fee_bps`) and enable Flight in the program config with
    /// `fee_bps`.
    pub fn enable_flight(&mut self, builder: &str, registered_fee_bps: u64, fee_bps: u16) {
        let actor = self
            .ctx
            .setup_flight_builder(builder, 100, registered_fee_bps);
        let authority = parse_pubkey(&actor.pubkey).unwrap();
        let trader = parse_pubkey(&actor.trader_account).unwrap();
        let ix = Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(self.ctx.signer_pubkey(ADMIN_SEED), true),
                AccountMeta::new(config_address(), false),
            ],
            data: ix_data(
                instruction::UPDATE_CONFIG,
                &UpdateConfigParams {
                    max_price_age_slots: 25,
                    flight_fee_bps: fee_bps,
                    flight_enabled: true,
                    flight_builder_authority: authority.to_bytes(),
                    flight_builder_trader_account: trader.to_bytes(),
                    new_policies_paused: false,
                },
            ),
        };
        expect_ok(self.send(vec![ix], ADMIN_SEED));
        self.builder = Some((authority, trader));
    }

    /// Grant the program's onboarder PDA Phoenix's trader-onboarding
    /// permission (fixture `payer` is the risk authority), as Phoenix would
    /// for delegated onboarding (DECISIONS.md D-007, option 3).
    pub fn grant_onboarding_permission(&mut self) {
        const TRADER_ONBOARDING_PERMISSION: u64 = 1 << 4;
        let payer = self.ctx.signer_pubkey("payer");
        let onboarder = onboarder_address();
        let permission = get_permission_address(&payer, &onboarder).unwrap();
        let create = Instruction {
            program_id: *PHOENIX_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
                AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
                AccountMeta::new_readonly(payer, true),
                AccountMeta::new(permission, false),
                AccountMeta::new_readonly(payer, false),
                AccountMeta::new_readonly(onboarder, false),
                AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            ],
            data: compute_discriminant("global:create_permission").to_vec(),
        };
        let set = set_permission_ix(payer, onboarder, TRADER_ONBOARDING_PERMISSION);
        expect_ok(self.send(vec![create, set], "payer"));
    }

    /// Hawkeye `ViewMargin` of `trader`, as a top-level view transaction.
    pub fn margin(&mut self, trader: &Pubkey) -> ViewMarginReturn {
        let (gti, atb) = self.arenas();
        let ix: Instruction = create_hawkeye_view_margin_ix(HawkeyeTraderViewAccounts {
            phoenix_program_id: *PHOENIX_PROGRAM_ID,
            global_config: *PHOENIX_GLOBAL_CONFIGURATION,
            global_trader_index: gti,
            active_trader_buffer: atb,
            perp_asset_map: self.address(&self.ctx.fixture.addresses.perp_asset_map),
            trader: *trader,
        })
        .into();
        let meta = expect_ok(self.send(vec![ix], "payer"));
        decode_hawkeye_return::<ViewMarginReturn>(&meta.return_data.data, "view_margin")
            .expect("Hawkeye margin return data")
    }

    // ------------------------------------------------------------------
    // Owners and onboarding
    // ------------------------------------------------------------------

    /// A new wallet with `usdc` fake USDC in its associated token account.
    pub fn new_owner(&mut self, seed: &'static str, usdc: u64) -> (Pubkey, Pubkey) {
        let owner = self.ctx.add_signer(seed, 50_000_000_000);
        let mint = self.ctx.fake_usdc_mint();
        let ix: Instruction = create_associated_token_account_idempotent_ix(owner, owner, mint)
            .unwrap()
            .into();
        expect_ok(self.send(vec![ix], seed));
        let ata = get_associated_token_address(&owner, &mint).unwrap();
        if usdc > 0 {
            self.ctx.mint_fake_usdc_to_token_account(ata, usdc);
        }
        (owner, ata)
    }

    pub fn policy_keys(
        &self,
        owner: Pubkey,
        owner_seed: &'static str,
        owner_usdc: Pubkey,
        policy_id: u64,
    ) -> PolicyKeys {
        let policy = pda(&[b"policy", owner.as_ref(), &policy_id.to_le_bytes()]);
        let authority = pda(&[b"authority", policy.as_ref()]);
        let child_trader = phoenix_trader(&authority, CHILD_SUBACCOUNT_INDEX);
        PolicyKeys {
            owner,
            owner_seed,
            owner_usdc,
            policy,
            authority,
            tip_vault: pda(&[b"tip_vault", policy.as_ref()]),
            parent_trader: phoenix_trader(&authority, PARENT_SUBACCOUNT_INDEX),
            child_trader,
            conditional_orders: conditional_orders_address(&child_trader),
            authority_usdc: get_associated_token_address(&authority, &self.ctx.fake_usdc_mint())
                .unwrap(),
            authority_phoenix: get_associated_token_address(
                &authority,
                &self.ctx.phoenix_collateral_mint(),
            )
            .unwrap(),
        }
    }

    /// Register the authority's Phoenix parent trader (any payer may) and,
    /// when `enable`, grant it trading capabilities with the fixture admin, as
    /// Phoenix onboarding does on mainnet (DECISIONS.md D-007). On the gated
    /// exchange a trader that is only registered cannot deposit or open.
    pub fn onboard(&mut self, keys: &PolicyKeys, enable: bool) {
        self.register_only(keys);
        if enable {
            let mut capabilities =
                self.fixture_ix("seedTaker0Collateral", "enableTaker0TraderCapabilities");
            capabilities.accounts[5] = AccountMeta::new(keys.parent_trader, false);
            expect_ok(self.send(vec![capabilities], "payer"));
        }
    }

    /// Change Phoenix's deposit cooldown (slots).
    pub fn set_deposit_cooldown(&mut self, slots: u64) {
        let global = *PHOENIX_GLOBAL_CONFIGURATION;
        let mut account = self.ctx.svm.get_account(&global).expect("global config");
        account.data[DEPOSIT_COOLDOWN_OFFSET..DEPOSIT_COOLDOWN_OFFSET + 8]
            .copy_from_slice(&slots.to_le_bytes());
        self.ctx.svm.set_account(global, account).unwrap();
    }

    /// Register the authority's Phoenix parent trader, nothing else.
    pub fn register_only(&mut self, keys: &PolicyKeys) {
        let mut register = self.fixture_ix("seedTaker0Collateral", "registerTaker0Trader");
        register.accounts[3] = AccountMeta::new(keys.owner, true);
        register.accounts[4] = AccountMeta::new_readonly(keys.authority, false);
        register.accounts[5] = AccountMeta::new(keys.parent_trader, false);
        expect_ok(self.send(vec![register], keys.owner_seed));
    }

    // ------------------------------------------------------------------
    // Program instructions
    // ------------------------------------------------------------------

    fn venue_tail(
        &self,
        keys: &PolicyKeys,
        funding: bool,
        venue: &VenueParams,
    ) -> Vec<AccountMeta> {
        let addresses = &self.ctx.fixture.addresses;
        let mut accounts = vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(HAWKEYE_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
            AccountMeta::new(self.address(&addresses.perp_asset_map), false),
            AccountMeta::new(self.orderbook(), false),
            AccountMeta::new(self.address(&self.market.spline), false),
            AccountMeta::new(keys.parent_trader, false),
            AccountMeta::new(keys.child_trader, false),
            AccountMeta::new(keys.conditional_orders, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ];
        if funding {
            accounts.extend([
                AccountMeta::new_readonly(EMBER_PROGRAM_ID, false),
                AccountMeta::new_readonly(self.address(&addresses.ember_state), false),
                AccountMeta::new(self.address(&addresses.ember_vault), false),
                AccountMeta::new_readonly(self.ctx.fake_usdc_mint(), false),
                AccountMeta::new(self.ctx.phoenix_collateral_mint(), false),
                AccountMeta::new(keys.authority_usdc, false),
                AccountMeta::new(keys.authority_phoenix, false),
                AccountMeta::new(self.address(&addresses.global_vault), false),
                AccountMeta::new(self.address(&addresses.withdraw_queue), false),
                AccountMeta::new_readonly(
                    Pubkey::new_from_array(ASSOCIATED_TOKEN_PROGRAM_ID),
                    false,
                ),
            ]);
        }
        if venue.flight {
            let (builder_authority, builder_trader) =
                self.builder.expect("Flight builder configured");
            accounts.extend([
                AccountMeta::new_readonly(FLIGHT_PROGRAM_ID, false),
                AccountMeta::new_readonly(get_flight_global_state_address().unwrap(), false),
                AccountMeta::new_readonly(builder_authority, false),
                AccountMeta::new(builder_trader, false),
                AccountMeta::new(
                    get_flight_builder_state_address(&builder_authority).unwrap(),
                    false,
                ),
            ]);
        }
        if venue.onboarding == ONBOARD_DELEGATED {
            let onboarder = onboarder_address();
            let risk_authority = self.ctx.signer_pubkey("payer");
            accounts.extend([
                AccountMeta::new_readonly(onboarder, false),
                AccountMeta::new(
                    get_permission_address(&risk_authority, &onboarder).unwrap(),
                    false,
                ),
            ]);
        }
        let (gti, atb) = self.arenas();
        accounts.extend(
            gti.into_iter()
                .chain(atb)
                .map(|key| AccountMeta::new(key, false)),
        );
        accounts
    }

    pub fn create_policy_ix(&self, keys: &PolicyKeys, params: &CreatePolicyParams) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(keys.owner, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(keys.tip_vault, false),
            AccountMeta::new(keys.owner_usdc, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.venue_tail(keys, true, &params.venue));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(instruction::CREATE_POLICY, params),
        }
    }

    pub fn rebalance_ix(&self, caller: &Pubkey, keys: &PolicyKeys) -> Instruction {
        self.rebalance_ix_with(caller, keys, self.venue_params())
    }

    pub fn rebalance_ix_with(
        &self,
        caller: &Pubkey,
        keys: &PolicyKeys,
        venue: VenueParams,
    ) -> Instruction {
        self.rebalance_ix_mode(caller, keys, venue, false)
    }

    /// `rebalance` with `record_only` (REVIEW.md L-4).
    pub fn record_ix_with(
        &self,
        caller: &Pubkey,
        keys: &PolicyKeys,
        venue: VenueParams,
    ) -> Instruction {
        self.rebalance_ix_mode(caller, keys, venue, true)
    }

    fn rebalance_ix_mode(
        &self,
        caller: &Pubkey,
        keys: &PolicyKeys,
        venue: VenueParams,
        record_only: bool,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(*caller, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(keys.tip_vault, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.venue_tail(keys, false, &venue));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(
                instruction::REBALANCE,
                &RebalanceParams { venue, record_only },
            ),
        }
    }

    pub fn close_policy_ix(&self, keys: &PolicyKeys, max_slippage_bps: u16) -> Instruction {
        self.close_policy_ix_with(keys, max_slippage_bps, self.venue_params())
    }

    pub fn close_policy_ix_with(
        &self,
        keys: &PolicyKeys,
        max_slippage_bps: u16,
        venue: VenueParams,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(keys.owner, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(keys.owner_usdc, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.venue_tail(keys, true, &venue));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(
                instruction::CLOSE_POLICY,
                &ClosePolicyParams {
                    max_slippage_bps,
                    venue,
                },
            ),
        }
    }

    /// `partial_close` of `share_bps` to the owner's account (D-053).
    pub fn partial_close_ix(&self, keys: &PolicyKeys, share_bps: u16) -> Instruction {
        let venue = self.venue_params();
        let mut accounts = vec![
            AccountMeta::new(keys.owner, true),
            AccountMeta::new_readonly(config_address(), false),
            AccountMeta::new(keys.policy, false),
            AccountMeta::new_readonly(keys.authority, false),
            AccountMeta::new(keys.owner_usdc, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(event_authority(), false),
            AccountMeta::new_readonly(PROGRAM_ID, false),
        ];
        accounts.extend(self.venue_tail(keys, true, &venue));
        Instruction {
            program_id: PROGRAM_ID,
            accounts,
            data: ix_data(
                instruction::PARTIAL_CLOSE,
                &ramphub_perp::params::PartialCloseParams {
                    share_bps,
                    max_slippage_bps: 200,
                    venue,
                },
            ),
        }
    }

    /// A long curve around the current fixture price `entry`: down
    /// checkpoints at -2% (7x) and -4% (5x), up at +2% (8.5x), stop at -7%,
    /// take-profit at +10%, starting at 8x. 8.5x is below the highest safe
    /// multiplier of the up zone (8.7x) on the fixture market's margin rules.
    pub fn long_curve(&self, entry: f64) -> CurveSettings {
        CurveSettings {
            side: 0,
            start_multiplier: 800,
            stop_price: self.ticks(entry * 0.93),
            take_profit_price: self.ticks(entry * 1.10),
            checkpoints: vec![
                CheckpointParam {
                    price: self.ticks(entry * 0.98),
                    multiplier: 700,
                },
                CheckpointParam {
                    price: self.ticks(entry * 0.96),
                    multiplier: 500,
                },
                CheckpointParam {
                    price: self.ticks(entry * 1.02),
                    multiplier: 850,
                },
            ],
            recovery_buffer_bps: 0,
            band_bps: 0,
            safety_margin_bps: 200,
            pullback: None,
        }
    }

    /// `long_curve` mirrored for a short: levels at +2% (7x) and +4% (5x)
    /// as price rises against it, 8.5x at -2%, stop at +7%, starting at 8x.
    /// The take-profit is at -5% rather than -10%: a short sized at 8.5x at
    /// -10% would liquidate within the safety margin of the -2% level, which
    /// the program rejects (highest safe 7.2x there on the fixture's SOL).
    pub fn short_curve(&self, entry: f64) -> CurveSettings {
        CurveSettings {
            side: 1,
            start_multiplier: 800,
            stop_price: self.ticks(entry * 1.07),
            take_profit_price: self.ticks(entry * 0.95),
            checkpoints: vec![
                CheckpointParam {
                    price: self.ticks(entry * 1.02),
                    multiplier: 700,
                },
                CheckpointParam {
                    price: self.ticks(entry * 1.04),
                    multiplier: 500,
                },
                CheckpointParam {
                    price: self.ticks(entry * 0.98),
                    multiplier: 850,
                },
            ],
            recovery_buffer_bps: 0,
            band_bps: 0,
            safety_margin_bps: 200,
            pullback: None,
        }
    }

    pub fn create_params(
        &self,
        policy_id: u64,
        collateral: u64,
        curve: CurveSettings,
    ) -> CreatePolicyParams {
        CreatePolicyParams {
            policy_id,
            collateral,
            curve,
            max_slippage_bps: 200,
            tip_lamports: 5_000,
            tip_deposit: 100_000_000,
            min_entry_price: 0,
            max_entry_price: 0,
            venue: self.venue_params(),
            child_subaccount: CHILD_SUBACCOUNT_INDEX,
            limit_price: 0,
        }
    }

    /// New owner, onboarded authority and an open policy.
    pub fn open_policy(
        &mut self,
        owner_seed: &'static str,
        collateral: u64,
        curve: CurveSettings,
    ) -> (PolicyKeys, TransactionMetadata) {
        let (owner, owner_usdc) = self.new_owner(owner_seed, 10 * collateral);
        let keys = self.policy_keys(owner, owner_seed, owner_usdc, 1);
        self.onboard(&keys, true);
        let params = self.create_params(1, collateral, curve);
        let meta = expect_ok(self.send(vec![self.create_policy_ix(&keys, &params)], owner_seed));
        (keys, meta)
    }

    pub fn crank(&mut self, keys: &PolicyKeys) -> TxResult {
        let crank = self.ctx.add_signer("crank", 10_000_000_000);
        self.send(vec![self.rebalance_ix(&crank, keys)], "crank")
    }

    // ------------------------------------------------------------------
    // State readers
    // ------------------------------------------------------------------

    pub fn policy(&self, keys: &PolicyKeys) -> Policy {
        let account = self.ctx.svm.get_account(&keys.policy).expect("policy");
        *bytemuck::from_bytes::<Policy>(&account.data)
    }

    pub fn token_balance(&self, account: &Pubkey) -> u64 {
        self.ctx.token_amount(account)
    }

    pub fn lamports(&self, account: &Pubkey) -> u64 {
        self.ctx
            .svm
            .get_account(account)
            .map(|a| a.lamports)
            .unwrap_or(0)
    }

    /// Signed child position of the market's asset.
    pub fn child_lots(&self, keys: &PolicyKeys, asset_id: u32) -> i64 {
        let data = self.ctx.account_data(&keys.child_trader);
        let trader = Trader::try_from_account_bytes(&data).expect("trader decodes");
        trader
            .positions()
            .find(|(id, _)| *id == asset_id as u64)
            .map(|(_, position)| position.base_lot_position().as_inner())
            .unwrap_or(0)
    }

    /// `(raw index, order)` of every active conditional order.
    pub fn active_conditionals(&self, keys: &PolicyKeys) -> Vec<(u8, ConditionalOrder)> {
        let data = self.ctx.account_data(&keys.conditional_orders);
        let orders = ConditionalOrders::try_from_account_bytes(&data).expect("decodes");
        orders
            .iter()
            .enumerate()
            .filter_map(|(index, order)| {
                let order = order.expect("order decodes");
                order.is_active().then_some((index as u8, order))
            })
            .collect()
    }

    // ------------------------------------------------------------------
    // Conditional order execution (what Phoenix's executor does)
    // ------------------------------------------------------------------

    fn executor(&mut self) -> (Pubkey, Pubkey) {
        let payer = self.ctx.signer_pubkey("payer");
        let executor = self.ctx.signer_pubkey(EXECUTOR_SEED);
        let permission = get_permission_address(&payer, &executor).unwrap();
        if self.ctx.svm.get_account(&permission).is_none() {
            let create = Instruction {
                program_id: *PHOENIX_PROGRAM_ID,
                accounts: vec![
                    AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
                    AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
                    AccountMeta::new_readonly(payer, true),
                    AccountMeta::new(permission, false),
                    AccountMeta::new_readonly(payer, false),
                    AccountMeta::new_readonly(executor, false),
                    AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
                ],
                data: compute_discriminant("global:create_permission").to_vec(),
            };
            let set = set_permission_ix(payer, executor, STOP_LOSS_PERMISSION);
            expect_ok(self.send(vec![create, set], "payer"));
        }
        (executor, permission)
    }

    /// Ping the child's conditional orders so the executor tracks them.
    pub fn ping_conditionals(&mut self, keys: &PolicyKeys) {
        let (executor, permission) = self.executor();
        let (gti, atb) = self.arenas();
        let mut accounts = vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
            AccountMeta::new_readonly(executor, true),
            AccountMeta::new(permission, false),
            AccountMeta::new(self.orderbook(), false),
            AccountMeta::new(keys.child_trader, false),
        ];
        accounts.extend(gti.iter().chain(&atb).map(|k| AccountMeta::new(*k, false)));
        accounts.push(AccountMeta::new(keys.conditional_orders, false));
        let ix = Instruction {
            program_id: *PHOENIX_PROGRAM_ID,
            accounts,
            data: compute_discriminant("global:ping_conditional_orders").to_vec(),
        };
        expect_ok(self.send(vec![ix], EXECUTOR_SEED));
    }

    /// Execute conditional order `index` in `direction` as the executor.
    pub fn execute_conditional(
        &mut self,
        keys: &PolicyKeys,
        index: u8,
        direction: Direction,
    ) -> TxResult {
        let (executor, permission) = self.executor();
        let (gti, atb) = self.arenas();
        let addresses = &self.ctx.fixture.addresses;
        let mut accounts = vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
            AccountMeta::new_readonly(executor, true),
            AccountMeta::new(permission, false),
            AccountMeta::new(keys.child_trader, false),
            AccountMeta::new(self.address(&addresses.perp_asset_map), false),
        ];
        accounts.extend(gti.iter().chain(&atb).map(|k| AccountMeta::new(*k, false)));
        accounts.extend([
            AccountMeta::new(self.orderbook(), false),
            AccountMeta::new(self.address(&self.market.spline), false),
            AccountMeta::new(keys.conditional_orders, false),
        ]);
        let mut data = compute_discriminant("global:execute_conditional_orders").to_vec();
        data.push(index);
        data.push(direction as u8);
        let ix = Instruction {
            program_id: *PHOENIX_PROGRAM_ID,
            accounts,
            data,
        };
        self.send(vec![ix], EXECUTOR_SEED)
    }
}

/// Phoenix `set_permission` (Rise SDK localnet tests).
fn set_permission_ix(authority: Pubkey, user: Pubkey, permission: u64) -> Instruction {
    #[derive(BorshSerialize)]
    struct SetPermissionData {
        permission: u64,
        expires_at_timestamp: Option<i64>,
        allowed_signer_actions: Option<i64>,
    }
    let mut data = compute_discriminant("global:set_permission").to_vec();
    data.extend(
        borsh::to_vec(&SetPermissionData {
            permission,
            expires_at_timestamp: None,
            allowed_signer_actions: None,
        })
        .unwrap(),
    );
    Instruction {
        program_id: *PHOENIX_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(get_permission_address(&authority, &user).unwrap(), false),
            AccountMeta::new_readonly(authority, true),
            AccountMeta::new_readonly(user, false),
        ],
        data,
    }
}

/// Exchange status byte in the global configuration (`phoenix_layout`).
pub const EXCHANGE_STATUS_OFFSET: usize = 504;
/// Status bit set on mainnet (`0b1000_0011` at slot 452732337) but not on
/// the fixture (`0b1000_0001`): new traders register without the deposit,
/// withdraw and risk-increase capabilities until onboarded, and delegated
/// capability changes are allowed (`tests/phoenix_probe.rs`).
pub const EXCHANGE_GATED: u8 = 0b10;

/// Make the fixture exchange gated like mainnet.
pub fn gate_exchange(ctx: &mut SdkLocalnetContext) {
    let global = *PHOENIX_GLOBAL_CONFIGURATION;
    let mut account = ctx.svm.get_account(&global).expect("global config");
    account.data[EXCHANGE_STATUS_OFFSET] |= EXCHANGE_GATED;
    ctx.svm.set_account(global, account).unwrap();
}

/// Deposit cooldown field of the global configuration (`phoenix_layout`).
pub const DEPOSIT_COOLDOWN_OFFSET: usize = 512;
/// The fixture's deposit cooldown (mainnet used 0 at slot 452732337).
pub const DEPOSIT_COOLDOWN_SLOTS: u64 = 150;

/// Make the fixture exchange ungated again (its default).
pub fn ungate_exchange(ctx: &mut SdkLocalnetContext) {
    let global = *PHOENIX_GLOBAL_CONFIGURATION;
    let mut account = ctx.svm.get_account(&global).expect("global config");
    account.data[EXCHANGE_STATUS_OFFSET] &= !EXCHANGE_GATED;
    ctx.svm.set_account(global, account).unwrap();
}

fn skip<T>(reason: &str) -> Option<T> {
    if sdk_localnet_vm_required() {
        panic!("Phoenix integration tests required but {reason}");
    }
    eprintln!("skipping Phoenix integration test: {reason}; see scripts/test-integration.sh");
    None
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
