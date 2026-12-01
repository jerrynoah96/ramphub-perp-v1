//! Keep the local Phoenix exchange in step with Phoenix's live market.
//!
//! Reads one JSON message per line on stdin (the local network's price feed
//! writes them):
//!
//! ```json
//! {"symbol":"SOL","mark":119.6,"spot":119.58,"bids":[[119.57,58.5]],"asks":[[119.59,58.5]]}
//! ```
//!
//! For each message it updates the market's oracle (mark and spot prices,
//! signed by the fixture's oracle authority) and replaces the maker's resting
//! orders with the given levels, so Phoenix's own matching engine fills
//! traders against a copy of the live book. After each round it acts as
//! Phoenix's conditional-order executor for every active policy: Phoenix
//! itself decides whether a stop or take-profit has triggered; the executor
//! only submits. Writes one JSON event per line on stdout.
//!
//! The oracle update encoding follows `phoenix-rise-litesvm-test`'s
//! `instructions.rs` (MIT, Ellipsis Labs); the order, cancel and conditional
//! order instructions come from the Rise builders.

use std::collections::HashSet;
use std::io::BufRead;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use borsh::{BorshSerialize, to_vec};
use phoenix_rise::accounts::conditional_orders::ConditionalOrders;
use phoenix_rise::accounts::orderbook::Orderbook;
use phoenix_rise::ix::cancel_orders::{CancelAllParams, create_cancel_all_ix};
use phoenix_rise::ix::constants::{
    PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID, compute_discriminant,
    get_conditional_orders_address, get_permission_address,
};
use phoenix_rise::ix::discriminants::PhoenixInstruction;
use phoenix_rise::ix::multi_limit_order::{
    MultiLimitOrderParams, create_place_multi_limit_order_ix,
};
use phoenix_rise::ix::order_packet::CondensedOrder;
use phoenix_rise::ix::types::Direction;
use phoenix_rise_litesvm_test::{
    FixtureMarket, FixturePrice, SdkLocalnetFixture, decode_fixture_instruction, parse_pubkey,
    parse_pubkeys,
};
use ramphub_perp::state::policy::{Policy, PolicyStatus};
use serde::Deserialize;
use solana_commitment_config::CommitmentConfig;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_rpc_client::rpc_client::RpcClient;
use solana_signer::Signer;
use solana_transaction::Transaction;

use crate::snapshot::{EXECUTOR_SEED, MAKER_SEED, ORACLE_SEED, PROGRAM_ID};

/// Levels per side copied from the live book (keeps a cancel-and-replace in
/// one transaction).
const LEVELS: usize = 15;
const COMPUTE_BUDGET: Pubkey =
    solana_pubkey::pubkey!("ComputeBudget111111111111111111111111111111");

#[derive(Deserialize)]
struct MarketMessage {
    symbol: String,
    mark: f64,
    spot: f64,
    #[serde(default)]
    bids: Vec<(f64, f64)>,
    #[serde(default)]
    asks: Vec<(f64, f64)>,
}

#[derive(BorshSerialize)]
struct OracleSymbol {
    symbol_bytes: [u8; 16],
}

#[derive(BorshSerialize)]
struct OraclePriceUpdate {
    perp_asset_id: OracleSymbol,
    new_exchange_perp_price: Option<FixturePrice>,
    new_exchange_spot_price: FixturePrice,
}

#[derive(BorshSerialize)]
struct OraclePriceUpdateInstruction {
    update_timestamp: u64,
    updates: Vec<OraclePriceUpdate>,
    flags: u8,
}

fn oracle_update_data(update_timestamp: u64, symbol: &str, mark: f64, spot: f64) -> Vec<u8> {
    let mut symbol_bytes = [0u8; 16];
    symbol_bytes[..symbol.len()].copy_from_slice(symbol.as_bytes());
    let payload = OraclePriceUpdateInstruction {
        update_timestamp,
        updates: vec![OraclePriceUpdate {
            perp_asset_id: OracleSymbol { symbol_bytes },
            new_exchange_perp_price: Some(FixturePrice::from_usd(mark)),
            new_exchange_spot_price: FixturePrice::from_usd(spot),
        }],
        flags: 0,
    };
    let mut data = PhoenixInstruction::UpdateOraclePricesWithOrdering
        .discriminant()
        .to_vec();
    data.extend(to_vec(&payload).expect("oracle update serializes"));
    data
}

fn emit(value: serde_json::Value) {
    println!("{value}");
}

pub struct Mirror {
    rpc: RpcClient,
    fixture: SdkLocalnetFixture,
    oracle: Keypair,
    maker: Keypair,
    executor: Keypair,
    maker_trader: Pubkey,
    perp_asset_map: Pubkey,
    gti: Vec<Pubkey>,
    atb: Vec<Pubkey>,
    quote_decimals: u8,
    oracle_template: Instruction,
    pinged: HashSet<Pubkey>,
    last_timestamp: u64,
}

fn read_keypair(path: &Path) -> Result<Keypair, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let bytes: Vec<u8> = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Keypair::try_from(bytes.as_slice()).map_err(|e| e.to_string())
}

impl Mirror {
    pub fn load(dir: &Path, rpc_url: &str) -> Result<Self, String> {
        let text = std::fs::read_to_string(dir.join("fixture.json")).map_err(|e| e.to_string())?;
        let fixture: SdkLocalnetFixture = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let keys = dir.join("keys");
        let maker_actor = fixture
            .actors
            .iter()
            .find(|a| a.seed == MAKER_SEED)
            .ok_or("maker actor missing")?
            .clone();
        let oracle_template = fixture
            .setup_transactions
            .iter()
            .chain(&fixture.action_templates)
            .find(|t| t.name == "oracleSetPrices")
            .and_then(|t| {
                t.instructions
                    .iter()
                    .find(|ix| ix.name == "updateOraclePrices")
            })
            .ok_or("oracle template missing")?;
        let oracle_template =
            decode_fixture_instruction(oracle_template).map_err(|e| format!("{e:?}"))?;
        let quote_decimals = fixture
            .mints
            .iter()
            .find(|m| m.name == "fakeUsdc")
            .ok_or("fake USDC missing")?
            .decimals;
        Ok(Self {
            rpc: RpcClient::new_with_commitment(rpc_url.to_string(), CommitmentConfig::confirmed()),
            perp_asset_map: parse_pubkey(&fixture.addresses.perp_asset_map)
                .map_err(|e| format!("{e:?}"))?,
            gti: parse_pubkeys(&fixture.addresses.global_trader_index),
            atb: parse_pubkeys(&fixture.addresses.active_trader_buffer),
            maker_trader: parse_pubkey(&maker_actor.trader_account)
                .map_err(|e| format!("{e:?}"))?,
            oracle: read_keypair(&keys.join(format!("{ORACLE_SEED}.json")))?,
            maker: read_keypair(&keys.join(format!("{MAKER_SEED}.json")))?,
            executor: read_keypair(&keys.join(format!("{EXECUTOR_SEED}.json")))?,
            quote_decimals,
            oracle_template,
            fixture,
            pinged: HashSet::new(),
            last_timestamp: 0,
        })
    }

    fn market(&self, symbol: &str) -> Option<&FixtureMarket> {
        self.fixture.markets.iter().find(|m| m.symbol == symbol)
    }

    /// Send without waiting for confirmation; preflight surfaces errors.
    fn send(
        &self,
        instructions: Vec<Instruction>,
        payer: &Keypair,
        signers: &[&Keypair],
    ) -> Result<(), String> {
        let blockhash = self.rpc.get_latest_blockhash().map_err(|e| e.to_string())?;
        let mut all = vec![payer];
        all.extend(
            signers
                .iter()
                .copied()
                .filter(|s| s.pubkey() != payer.pubkey()),
        );
        let tx = Transaction::new_signed_with_payer(
            &instructions,
            Some(&payer.pubkey()),
            &all,
            blockhash,
        );
        self.rpc
            .send_transaction(&tx)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn simulate_ok(&self, instructions: Vec<Instruction>, payer: &Keypair) -> bool {
        let Ok(blockhash) = self.rpc.get_latest_blockhash() else {
            return false;
        };
        let tx = Transaction::new_signed_with_payer(
            &instructions,
            Some(&payer.pubkey()),
            &[payer],
            blockhash,
        );
        matches!(self.rpc.simulate_transaction(&tx), Ok(result) if result.value.err.is_none())
    }

    fn next_timestamp(&mut self) -> u64 {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        self.last_timestamp = now.max(self.last_timestamp + 1);
        self.last_timestamp
    }

    fn apply(&mut self, message: &MarketMessage) -> Result<(), String> {
        let market = self
            .market(&message.symbol)
            .ok_or_else(|| format!("unknown market {}", message.symbol))?
            .clone();
        if !(message.mark > 0.0 && message.spot > 0.0) {
            return Err("prices must be positive".into());
        }
        let mut oracle = self.oracle_template.clone();
        oracle.data = oracle_update_data(
            self.next_timestamp(),
            &market.symbol,
            message.mark,
            message.spot,
        );
        self.send(vec![compute_units(1_400_000), oracle], &self.oracle, &[])?;

        let lot =
            |quantity: f64| (quantity * 10f64.powi(market.base_lot_decimals as i32)).floor() as u64;
        let level = |(price, quantity): &(f64, f64)| {
            let size = lot(*quantity);
            (size > 0 && *price > 0.0).then(|| CondensedOrder {
                price_in_ticks: market.price_usd_to_ticks(*price, self.quote_decimals),
                size_in_base_lots: size,
                last_valid_slot: None,
            })
        };
        let bids: Vec<_> = message.bids.iter().filter_map(level).take(LEVELS).collect();
        let asks: Vec<_> = message.asks.iter().filter_map(level).take(LEVELS).collect();
        let orderbook = parse_pubkey(&market.orderbook).unwrap();
        let spline = parse_pubkey(&market.spline).unwrap();
        let cancel: Instruction = create_cancel_all_ix(
            CancelAllParams::builder()
                .trader(self.maker.pubkey())
                .trader_account(self.maker_trader)
                .perp_asset_map(self.perp_asset_map)
                .orderbook(orderbook)
                .spline_collection(spline)
                .global_trader_index(self.gti.clone())
                .active_trader_buffer(self.atb.clone())
                .build()
                .map_err(|e| format!("{e:?}"))?,
        )
        .map_err(|e| format!("{e:?}"))?
        .into();
        let mut instructions = vec![compute_units(1_000_000), cancel];
        if !bids.is_empty() || !asks.is_empty() {
            let place: Instruction = create_place_multi_limit_order_ix(
                MultiLimitOrderParams::builder()
                    .trader(self.maker.pubkey())
                    .trader_account(self.maker_trader)
                    .perp_asset_map(self.perp_asset_map)
                    .orderbook(orderbook)
                    .spline_collection(spline)
                    .global_trader_index(self.gti.clone())
                    .active_trader_buffer(self.atb.clone())
                    .bids(bids)
                    .asks(asks)
                    .symbol(market.symbol.clone())
                    .build()
                    .map_err(|e| format!("{e:?}"))?,
            )
            .map_err(|e| format!("{e:?}"))?
            .into();
            instructions.push(place);
        }
        self.send(instructions, &self.maker, &[])
    }

    /// The market's resting orders as decoded by Rise, aggregated by price:
    /// `[[ticks, base lots]]`, best first.
    fn read_book(&self, market: &FixtureMarket) -> Option<serde_json::Value> {
        let account = self
            .rpc
            .get_account(&parse_pubkey(&market.orderbook).ok()?)
            .ok()?;
        // Rise's zero-copy view needs aligned bytes.
        let mut words = vec![0u64; account.data.len().div_ceil(8)];
        let bytes = &mut bytemuck::cast_slice_mut::<u64, u8>(&mut words)[..account.data.len()];
        bytes.copy_from_slice(&account.data);
        let book = Orderbook::try_from_account_bytes(bytes).ok()?;
        let levels = |side: &mut dyn Iterator<Item = (u64, u64)>| {
            let mut out: Vec<(u64, u64)> = Vec::new();
            for (price, lots) in side {
                if let Some(last) = out.last_mut().filter(|last| last.0 == price) {
                    last.1 += lots;
                } else if out.len() >= LEVELS {
                    break;
                } else {
                    out.push((price, lots));
                }
            }
            out
        };
        let bids = levels(&mut book.bid_orders().map(|e| {
            (
                e.order_id().price_in_ticks.as_inner(),
                e.order().num_base_lots_remaining().as_inner(),
            )
        }));
        let asks = levels(&mut book.ask_orders().map(|e| {
            (
                e.order_id().price_in_ticks.as_inner(),
                e.order().num_base_lots_remaining().as_inner(),
            )
        }));
        Some(
            serde_json::json!({"event": "book", "symbol": market.symbol, "bids": bids, "asks": asks}),
        )
    }

    /// Active policies' child traders.
    fn active_children(&self) -> Vec<(Pubkey, Pubkey)> {
        let Ok(accounts) = self.rpc.get_program_accounts(&PROGRAM_ID) else {
            return vec![];
        };
        accounts
            .into_iter()
            .filter(|(_, account)| account.data.len() == Policy::LEN)
            .filter_map(|(address, account)| {
                let policy = read_policy(&account.data)?;
                (policy.status() == Some(PolicyStatus::Active)
                    && policy.discriminator == ramphub_perp::discriminator::account::POLICY)
                    .then(|| (address, Pubkey::new_from_array(policy.child_trader)))
            })
            .collect()
    }

    /// Ping new conditional orders and execute any that Phoenix accepts.
    fn execute_conditionals(&mut self) {
        for (policy_address, child) in self.active_children() {
            let Ok(conditional) = get_conditional_orders_address(&child) else {
                continue;
            };
            let Ok(account) = self.rpc.get_account(&conditional) else {
                continue;
            };
            let Ok(orders) = ConditionalOrders::try_from_account_bytes(&account.data) else {
                continue;
            };
            let Some(market) = self.policy_market(&policy_address) else {
                continue;
            };
            let active: Vec<u8> = orders
                .iter()
                .enumerate()
                .filter_map(|(i, order)| order.ok().filter(|o| o.is_active()).map(|_| i as u8))
                .collect();
            if active.is_empty() {
                continue;
            }
            if self.pinged.insert(conditional) {
                let ping = self.ping_ix(&market, &child, &conditional);
                if let Err(error) = self.send(vec![ping], &self.executor, &[]) {
                    emit(
                        serde_json::json!({"event": "error", "message": format!("ping {child}: {error}")}),
                    );
                }
            }
            for index in active {
                for direction in [Direction::LessThan, Direction::GreaterThan] {
                    let ix = self.execute_ix(&market, &child, &conditional, index, direction);
                    let instructions = vec![compute_units(1_400_000), ix];
                    if self.simulate_ok(instructions.clone(), &self.executor) {
                        match self.send(instructions, &self.executor, &[]) {
                            Ok(()) => emit(serde_json::json!({
                                "event": "conditionalExecuted",
                                "policy": policy_address.to_string(),
                                "index": index,
                            })),
                            Err(error) => {
                                emit(serde_json::json!({"event": "error", "message": error}))
                            }
                        }
                    }
                }
            }
        }
    }

    fn policy_market(&self, policy: &Pubkey) -> Option<FixtureMarket> {
        let account = self.rpc.get_account(policy).ok()?;
        let policy = read_policy(&account.data)?;
        let market = Pubkey::new_from_array(policy.market).to_string();
        self.fixture
            .markets
            .iter()
            .find(|m| m.orderbook == market)
            .cloned()
    }

    fn permission(&self) -> Pubkey {
        let payer = parse_pubkey(
            &self
                .fixture
                .signers
                .iter()
                .find(|s| s.seed == "payer")
                .unwrap()
                .pubkey,
        )
        .unwrap();
        get_permission_address(&payer, &self.executor.pubkey()).unwrap()
    }

    /// `ping_conditional_orders` (Rise SDK localnet tests).
    fn ping_ix(&self, market: &FixtureMarket, child: &Pubkey, conditional: &Pubkey) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
            AccountMeta::new_readonly(self.executor.pubkey(), true),
            AccountMeta::new(self.permission(), false),
            AccountMeta::new(parse_pubkey(&market.orderbook).unwrap(), false),
            AccountMeta::new(*child, false),
        ];
        accounts.extend(
            self.gti
                .iter()
                .chain(&self.atb)
                .map(|k| AccountMeta::new(*k, false)),
        );
        accounts.push(AccountMeta::new(*conditional, false));
        Instruction {
            program_id: *PHOENIX_PROGRAM_ID,
            accounts,
            data: compute_discriminant("global:ping_conditional_orders").to_vec(),
        }
    }

    /// `execute_conditional_orders` (Rise SDK localnet tests).
    fn execute_ix(
        &self,
        market: &FixtureMarket,
        child: &Pubkey,
        conditional: &Pubkey,
        index: u8,
        direction: Direction,
    ) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
            AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
            AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
            AccountMeta::new_readonly(self.executor.pubkey(), true),
            AccountMeta::new(self.permission(), false),
            AccountMeta::new(*child, false),
            AccountMeta::new(self.perp_asset_map, false),
        ];
        accounts.extend(
            self.gti
                .iter()
                .chain(&self.atb)
                .map(|k| AccountMeta::new(*k, false)),
        );
        accounts.extend([
            AccountMeta::new(parse_pubkey(&market.orderbook).unwrap(), false),
            AccountMeta::new(parse_pubkey(&market.spline).unwrap(), false),
            AccountMeta::new(*conditional, false),
        ]);
        let mut data = compute_discriminant("global:execute_conditional_orders").to_vec();
        data.push(index);
        data.push(direction as u8);
        Instruction {
            program_id: *PHOENIX_PROGRAM_ID,
            accounts,
            data,
        }
    }
}

fn read_policy(data: &[u8]) -> Option<Policy> {
    (data.len() == Policy::LEN).then(|| bytemuck::pod_read_unaligned(data))
}

fn compute_units(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data,
    }
}

pub fn run(dir: &Path, rpc_url: &str) -> Result<(), String> {
    let mut mirror = Mirror::load(dir, rpc_url)?;
    emit(serde_json::json!({"event": "ready"}));
    let mut last_execute = Instant::now() - Duration::from_secs(10);
    for line in std::io::stdin().lock().lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<MarketMessage>(&line) {
            Ok(message) => match mirror.apply(&message) {
                Ok(()) => {
                    emit(
                        serde_json::json!({"event": "mirrored", "symbol": message.symbol, "mark": message.mark}),
                    );
                    if let Some(book) = mirror
                        .market(&message.symbol)
                        .cloned()
                        .and_then(|m| mirror.read_book(&m))
                    {
                        emit(book);
                    }
                }
                Err(error) => emit(
                    serde_json::json!({"event": "error", "symbol": message.symbol, "message": error}),
                ),
            },
            Err(error) => emit(
                serde_json::json!({"event": "error", "message": format!("bad message: {error}")}),
            ),
        }
        if last_execute.elapsed() >= Duration::from_secs(1) {
            mirror.execute_conditionals();
            last_execute = Instant::now();
        }
    }
    Ok(())
}

/// Print one market's price components as Phoenix stores them (debugging).
pub fn inspect(dir: &Path, rpc_url: &str, symbol: &str) -> Result<(), String> {
    use phoenix_rise::accounts::perp_asset_map::PerpAssetMap;
    let mirror = Mirror::load(dir, rpc_url)?;
    let account = mirror
        .rpc
        .get_account(&mirror.perp_asset_map)
        .map_err(|e| e.to_string())?;
    let mut words = vec![0u64; account.data.len().div_ceil(8)];
    let bytes = &mut bytemuck::cast_slice_mut::<u64, u8>(&mut words)[..account.data.len()];
    bytes.copy_from_slice(&account.data);
    let map = PerpAssetMap::try_from_account_bytes(bytes).map_err(|e| format!("{e:?}"))?;
    let entry = map
        .find_by_symbol(symbol)
        .map_err(|e| format!("{e:?}"))?
        .ok_or("no such market")?;
    let price = &entry.metadata.oracle_price().mark_price;
    println!("slot now: {:?}", mirror.rpc.get_slot());
    println!("mark: {:?}", price.price);
    println!(
        "finalized mark: {:?}",
        entry.metadata.finalized_mark_price()
    );
    println!("spot: {:?}", price.spot_price_component);
    println!("perp: {:?}", price.perp_price_component);
    println!("book: {:?}", price.book_price_component);
    println!(
        "divergence radius {} min responses {} book hard stale x{} oracle hard stale x{}",
        price.oracle_divergence_radius,
        price.min_oracle_responses,
        price.book_hard_stale_multiplier,
        price.oracle_hard_stale_multiplier
    );
    println!(
        "validated slots: {:?}",
        price.mark_price_last_validated_slot
    );
    println!(
        "oracle timestamps: {:?}",
        price.oracle_last_updated_timestamps
    );
    Ok(())
}

/// Print every active policy's conditional orders and what Phoenix says when
/// the executor tries them (debugging).
pub fn conditionals(dir: &Path, rpc_url: &str) -> Result<(), String> {
    let mirror = Mirror::load(dir, rpc_url)?;
    for (policy, child) in mirror.active_children() {
        let conditional = get_conditional_orders_address(&child).map_err(|e| format!("{e:?}"))?;
        println!("policy {policy} child {child} conditional {conditional}");
        let Some(market) = mirror.policy_market(&policy) else {
            println!("  market not found");
            continue;
        };
        let account = mirror
            .rpc
            .get_account(&conditional)
            .map_err(|e| e.to_string())?;
        let orders = ConditionalOrders::try_from_account_bytes(&account.data)
            .map_err(|e| format!("{e:?}"))?;
        for (index, order) in orders.iter().enumerate() {
            let Ok(order) = order else { continue };
            if !order.is_active() {
                continue;
            }
            println!("  [{index}] {order:?}");
            for direction in [Direction::LessThan, Direction::GreaterThan] {
                let ix = mirror.execute_ix(&market, &child, &conditional, index as u8, direction);
                let blockhash = mirror
                    .rpc
                    .get_latest_blockhash()
                    .map_err(|e| e.to_string())?;
                let tx = Transaction::new_signed_with_payer(
                    &[compute_units(1_400_000), ix],
                    Some(&mirror.executor.pubkey()),
                    &[&mirror.executor],
                    blockhash,
                );
                let result = mirror
                    .rpc
                    .simulate_transaction(&tx)
                    .map_err(|e| e.to_string())?;
                println!("  {direction:?}: {:?}", result.value.err);
                for log in result
                    .value
                    .logs
                    .unwrap_or_default()
                    .iter()
                    .rev()
                    .take(25)
                    .rev()
                {
                    println!("    {log}");
                }
            }
        }
    }
    Ok(())
}
