//! Simulated exchange for the `stub-venue` test build.
//!
//! It mirrors the Phoenix behaviours the program depends on, nothing more:
//!
//! * a mark price with the slot it was set (staleness),
//! * isolated collateral held in an SPL token vault, equity marked to the mark
//!   price, taker fees in parts per million,
//! * immediate-or-cancel orders at the mark price, respecting the limit price,
//!   reduce-only, an optional per-order liquidity cap (partial fills) and an
//!   initial-margin check on risk-increasing orders,
//! * a native stop-loss / take-profit that anyone can trigger with
//!   `stub_trigger` once the mark price crosses it (standing in for Phoenix's
//!   conditional-order executor), sized to the size last set by the program.
//!
//! The stub is never part of a deployable build.

use borsh::{BorshDeserialize, BorshSerialize};
use bytemuck::{Pod, Zeroable};
use curve_math::types::Side;
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::{Pubkey, find_program_address};
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use super::{
    Fill, FloorRequest, MarketSnapshot, OrderRequest, PositionSnapshot, TraderKeys, VenueMode,
    Withdrawal,
};
use crate::ID;
use crate::checks::{create_pda_account, require_signer, require_token_program, token_account};
use crate::discriminator::account;
use crate::error::RamphubError;
use crate::params::parse;
use crate::state::{init_mut, load, load_mut};

pub const STUB_MARKET_SEED: &[u8] = b"stub_market";
pub const STUB_TRADER_SEED: &[u8] = b"stub_trader";
pub const STUB_VAULT_SEED: &[u8] = b"stub_vault";

/// Venue-specific instruction parameters (none for the stub).
#[derive(Clone, Debug, Default, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct VenueParams {}

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct StubMarket {
    pub discriminator: [u8; 8],
    pub admin: [u8; 32],
    pub collateral_mint: [u8; 32],
    pub vault: [u8; 32],
    pub market_id: u64,
    pub mark_price: u64,
    pub price_slot: u64,
    pub tick_size: u64,
    /// Largest fill per order in base lots (`0` = unlimited).
    pub liquidity_cap_lots: u64,
    pub fee_ppm: u32,
    pub max_multiplier: u32,
    pub asset_id: u32,
    pub maintenance_factor_bps: u16,
    pub bump: u8,
    pub vault_authority_bump: u8,
    pub base_lot_decimals: i8,
    pub _padding: [u8; 7],
}

const _: () = assert!(core::mem::size_of::<StubMarket>() == 168);

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct StubTrader {
    pub discriminator: [u8; 8],
    pub authority: [u8; 32],
    pub market: [u8; 32],
    /// Cash collateral in quote lots.
    pub collateral: i64,
    /// Signed position in base lots.
    pub base_lots: i64,
    /// Signed quote lots paid for the position (negative when received).
    pub cost_basis: i64,
    pub stop_price: u64,
    pub take_profit_price: u64,
    /// Size the native floor closes when triggered, in base lots.
    pub floor_size_lots: u64,
    /// `0` none, `1` stop executed, `2` take-profit executed.
    pub triggered: u8,
    pub floor_active: u8,
    pub floor_side: u8,
    pub bump: u8,
    pub _padding: [u8; 4],
}

const _: () = assert!(core::mem::size_of::<StubTrader>() == 128);

impl StubTrader {
    fn equity(&self, price_per_lot: u128) -> i128 {
        self.collateral as i128 + self.base_lots as i128 * price_per_lot as i128
            - self.cost_basis as i128
    }

    /// Apply a fill of `signed_lots` at `price_per_lot` quote lots per lot.
    fn apply_fill(&mut self, signed_lots: i64, price_per_lot: u128, fee: u64) {
        let quote = signed_lots as i128 * price_per_lot as i128;
        self.cost_basis = (self.cost_basis as i128 + quote) as i64;
        self.base_lots += signed_lots;
        self.collateral -= fee as i64;
        if self.base_lots == 0 {
            // Realize PnL into collateral once flat.
            self.collateral -= self.cost_basis;
            self.cost_basis = 0;
        }
    }
}

fn fee_for(lots: u64, price_per_lot: u128, fee_ppm: u32) -> u64 {
    let raw = (lots as u128 * price_per_lot * fee_ppm as u128).div_ceil(1_000_000);
    raw.min(u64::MAX as u128) as u64
}

/// Accounts of the stub venue tail:
///
/// * `Trading`: `[stub_market (w), stub_trader (w)]`
/// * `Funding`: `[stub_market (w), stub_trader (w), stub_vault (w), stub_vault_authority]`
pub struct Venue<'a> {
    market: &'a AccountInfo,
    trader: &'a AccountInfo,
    vault: Option<&'a AccountInfo>,
    vault_authority: Option<&'a AccountInfo>,
}

impl<'a> Venue<'a> {
    /// The simulated exchange charges its own fee and ignores Flight.
    pub fn load(
        tail: &'a [AccountInfo],
        _params: &VenueParams,
        mode: VenueMode,
        _route: super::FlightRoute,
    ) -> Result<Self, ProgramError> {
        let venue = match (mode, tail) {
            (VenueMode::Trading, [market, trader, ..]) => Self {
                market,
                trader,
                vault: None,
                vault_authority: None,
            },
            (VenueMode::Funding, [market, trader, vault, vault_authority, ..]) => Self {
                market,
                trader,
                vault: Some(vault),
                vault_authority: Some(vault_authority),
            },
            _ => return Err(RamphubError::InvalidVenueAccounts.into()),
        };
        // Validate the market account.
        load::<StubMarket>(venue.market, &ID, &account::STUB_MARKET)?;
        if let (Some(vault), Some(authority)) = (venue.vault, venue.vault_authority) {
            let market = load::<StubMarket>(venue.market, &ID, &account::STUB_MARKET)?;
            if vault.key() != &market.vault {
                return Err(RamphubError::InvalidVenueAccounts.into());
            }
            crate::pda::verify_with_bump(
                authority,
                &[STUB_VAULT_SEED, venue.market.key()],
                market.vault_authority_bump,
            )?;
        }
        Ok(venue)
    }

    /// The trader account expected for `authority`.
    fn expected_trader(&self, authority: &Pubkey) -> (Pubkey, u8) {
        find_program_address(&[STUB_TRADER_SEED, authority], &ID)
    }

    /// Verify the tail matches what the policy recorded at creation.
    pub fn check_policy(&self, market: &Pubkey, parent: &Pubkey, child: &Pubkey) -> ProgramResult {
        if self.market.key() != market || self.trader.key() != parent || self.trader.key() != child
        {
            return Err(RamphubError::InvalidVenueAccounts.into());
        }
        Ok(())
    }

    pub fn market_key(&self) -> &Pubkey {
        self.market.key()
    }

    pub fn collateral_mint(&self) -> Result<Pubkey, ProgramError> {
        Ok(load::<StubMarket>(self.market, &ID, &account::STUB_MARKET)?.collateral_mint)
    }

    pub fn market_snapshot(&self) -> Result<MarketSnapshot, ProgramError> {
        let market = load::<StubMarket>(self.market, &ID, &account::STUB_MARKET)?;
        Ok(MarketSnapshot {
            mark_price: market.mark_price,
            price_slot: market.price_slot,
            tick_size: market.tick_size,
            base_lot_decimals: market.base_lot_decimals,
            max_multiplier: market.max_multiplier,
            maintenance_factor_bps: market.maintenance_factor_bps,
            asset_id: market.asset_id,
            max_position_lots: 0,
            spot_prices: {
                let mut prices = [(0, 0); crate::venue::SPOT_PRICE_SOURCES];
                prices[0] = (market.price_slot, market.mark_price);
                prices
            },
        })
    }

    /// The simulated market is always active.
    pub fn market_active(&self) -> bool {
        true
    }

    /// Signed position in base lots (the simulated venue has one market).
    pub fn settled_lots(&self, _asset_id: u32) -> Result<i64, ProgramError> {
        Ok(load::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?.base_lots)
    }

    pub fn position(&self, market: &MarketSnapshot) -> Result<PositionSnapshot, ProgramError> {
        let trader = load::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
        Ok(PositionSnapshot {
            base_lots: trader.base_lots,
            equity: trader.equity(market.price_per_lot()),
        })
    }

    /// Register (or attach to) the authority's trader account.
    pub fn open_trader(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
        _authority_signer: &[Signer],
        _child_subaccount: u8,
    ) -> Result<TraderKeys, ProgramError> {
        let (expected, bump) = self.expected_trader(authority.key());
        if self.trader.key() != &expected {
            return Err(RamphubError::InvalidVenueAccounts.into());
        }
        if self.trader.data_is_empty() {
            let bump_seed = [bump];
            let seeds = [
                Seed::from(STUB_TRADER_SEED),
                Seed::from(authority.key().as_ref()),
                Seed::from(&bump_seed[..]),
            ];
            create_pda_account(
                payer,
                self.trader,
                core::mem::size_of::<StubTrader>(),
                &ID,
                Signer::from(&seeds[..]),
            )?;
            let mut trader = init_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
            trader.authority = *authority.key();
            trader.market = *self.market.key();
            trader.bump = bump;
        } else {
            let trader = load::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
            if &trader.authority != authority.key() || &trader.market != self.market.key() {
                return Err(RamphubError::InvalidVenueAccounts.into());
            }
        }
        Ok(TraderKeys {
            market: *self.market.key(),
            parent_trader: *self.trader.key(),
            child_trader: *self.trader.key(),
        })
    }

    /// Move `amount` of collateral from the owner into the trader account.
    pub fn deposit(
        &self,
        owner: &AccountInfo,
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        amount: u64,
    ) -> ProgramResult {
        require_token_program(token_program)?;
        let vault = self.vault.ok_or(RamphubError::InvalidVenueAccounts)?;
        pinocchio_token::instructions::Transfer {
            from: owner_collateral,
            to: vault,
            authority: owner,
            amount,
        }
        .invoke()?;
        let mut trader = load_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
        trader.collateral = trader
            .collateral
            .checked_add(i64::try_from(amount).map_err(|_| RamphubError::MathOverflow)?)
            .ok_or(RamphubError::MathOverflow)?;
        Ok(())
    }

    /// Execute an immediate-or-cancel order at the mark price.
    pub fn place_order(
        &self,
        authority: &AccountInfo,
        _authority_signer: &[Signer],
        request: OrderRequest,
    ) -> Result<Fill, ProgramError> {
        let market = load::<StubMarket>(self.market, &ID, &account::STUB_MARKET)?;
        let mut trader = load_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
        if &trader.authority != authority.key() {
            return Err(RamphubError::InvalidVenueAccounts.into());
        }
        let mark = market.mark_price;
        let price_ok = if request.buy {
            mark <= request.limit_price
        } else {
            mark >= request.limit_price
        };
        if !price_ok || request.base_lots == 0 {
            return Ok(Fill::default());
        }
        let mut lots = request.base_lots;
        if market.liquidity_cap_lots != 0 {
            lots = lots.min(market.liquidity_cap_lots);
        }
        let current = trader.base_lots;
        if request.reduce_only {
            let reducible = if (request.buy && current < 0) || (!request.buy && current > 0) {
                current.unsigned_abs()
            } else {
                0
            };
            lots = lots.min(reducible);
            if lots == 0 {
                return Ok(Fill::default());
            }
        }
        let signed = if request.buy {
            lots as i64
        } else {
            -(lots as i64)
        };
        let price_per_lot = mark as u128 * market.tick_size as u128;
        let fee = fee_for(lots, price_per_lot, market.fee_ppm);
        let increases_risk = current.signum() * signed.signum() >= 0;
        trader.apply_fill(signed, price_per_lot, fee);
        if increases_risk {
            // Initial margin: notional / max leverage must not exceed equity.
            let notional = trader.base_lots.unsigned_abs() as u128 * price_per_lot;
            let equity = trader.equity(price_per_lot);
            let allowed = if equity <= 0 {
                0
            } else {
                equity as u128 * market.max_multiplier as u128 / 100
            };
            if notional > allowed {
                return Err(RamphubError::MarginExceeded.into());
            }
        }
        Ok(Fill { base_lots: lots })
    }

    /// Place or resize the native floor and take-profit.
    pub fn set_floor(
        &self,
        _payer: &AccountInfo,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        request: FloorRequest,
    ) -> ProgramResult {
        let mut trader = load_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
        trader.stop_price = request.stop_price;
        trader.take_profit_price = request.take_profit_price;
        trader.floor_size_lots = request.position_base_lots;
        trader.floor_side = request.side as u8;
        trader.floor_active = 1;
        Ok(())
    }

    pub fn cancel_floor(
        &self,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
    ) -> ProgramResult {
        let mut trader = load_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
        trader.floor_active = 0;
        trader.floor_size_lots = 0;
        Ok(())
    }

    /// Withdraw every free unit of collateral to the owner's account.
    /// Requires a flat position.
    pub fn withdraw_all(
        &self,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
    ) -> Result<Withdrawal, ProgramError> {
        require_token_program(token_program)?;
        let vault = self.vault.ok_or(RamphubError::InvalidVenueAccounts)?;
        let vault_authority = self
            .vault_authority
            .ok_or(RamphubError::InvalidVenueAccounts)?;
        let market = load::<StubMarket>(self.market, &ID, &account::STUB_MARKET)?;
        let amount = {
            let mut trader = load_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
            if trader.base_lots != 0 {
                return Err(RamphubError::PositionStillOpen.into());
            }
            let amount = trader.collateral.max(0) as u64;
            trader.collateral = 0;
            amount
        };
        if amount > 0 {
            let bump = [market.vault_authority_bump];
            let seeds = [
                Seed::from(STUB_VAULT_SEED),
                Seed::from(self.market.key().as_ref()),
                Seed::from(&bump[..]),
            ];
            pinocchio_token::instructions::Transfer {
                from: vault,
                to: owner_collateral,
                authority: vault_authority,
                amount,
            }
            .invoke_signed(&[Signer::from(&seeds[..])])?;
        }
        Ok(Withdrawal {
            forwarded: amount,
            pending: false,
        })
    }

    /// Withdraw up to `amount` of the trader's money to the owner while its
    /// position stays open, as long as the position still meets the initial
    /// margin afterwards (D-053). Returns what was sent.
    pub fn withdraw_amount(
        &self,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
        amount: u64,
    ) -> Result<u64, ProgramError> {
        require_token_program(token_program)?;
        let vault = self.vault.ok_or(RamphubError::InvalidVenueAccounts)?;
        let vault_authority = self
            .vault_authority
            .ok_or(RamphubError::InvalidVenueAccounts)?;
        let market = load::<StubMarket>(self.market, &ID, &account::STUB_MARKET)?;
        let price_per_lot = market.mark_price as u128 * market.tick_size as u128;
        let amount = {
            let mut trader = load_mut::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?;
            let equity = trader.equity(price_per_lot).max(0) as u64;
            let amount = amount.min(equity);
            trader.collateral = trader
                .collateral
                .checked_sub(i64::try_from(amount).map_err(|_| RamphubError::MathOverflow)?)
                .ok_or(RamphubError::MathOverflow)?;
            let notional = trader.base_lots.unsigned_abs() as u128 * price_per_lot;
            let left = trader.equity(price_per_lot).max(0) as u128;
            if notional > left * market.max_multiplier as u128 / 100 {
                return Err(RamphubError::MarginExceeded.into());
            }
            amount
        };
        if amount > 0 {
            let bump = [market.vault_authority_bump];
            let seeds = [
                Seed::from(STUB_VAULT_SEED),
                Seed::from(self.market.key().as_ref()),
                Seed::from(&bump[..]),
            ];
            pinocchio_token::instructions::Transfer {
                from: vault,
                to: owner_collateral,
                authority: vault_authority,
                amount,
            }
            .invoke_signed(&[Signer::from(&seeds[..])])?;
        }
        Ok(amount)
    }

    /// Which native order closed the position, if any (`1` stop, `2` TP).
    pub fn triggered(&self) -> Result<u8, ProgramError> {
        Ok(load::<StubTrader>(self.trader, &ID, &account::STUB_TRADER)?.triggered)
    }
}

// ---------------------------------------------------------------------------
// Stub-only instructions
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct StubInitMarketParams {
    pub market_id: u64,
    pub mark_price: u64,
    pub tick_size: u64,
    pub base_lot_decimals: i8,
    pub max_multiplier: u32,
    pub maintenance_factor_bps: u16,
    pub fee_ppm: u32,
    pub asset_id: u32,
    pub liquidity_cap_lots: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct StubSetPriceParams {
    pub mark_price: u64,
    /// Override the recorded price slot (staleness tests); `None` = now.
    pub price_slot: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct StubSetLiquidityParams {
    pub liquidity_cap_lots: u64,
}

/// `[admin (s,w), stub_market (w), vault, collateral_mint, system_program]`
pub fn process_init_market(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: StubInitMarketParams = parse(data)?;
    let [admin, market, vault, mint, system_program, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(admin)?;
    crate::checks::require_system_program(system_program)?;
    let id_bytes = params.market_id.to_le_bytes();
    let bump = crate::pda::verify(market, &[STUB_MARKET_SEED, &id_bytes])?;
    let (vault_authority, vault_authority_bump) =
        find_program_address(&[STUB_VAULT_SEED, market.key()], &ID);
    let (vault_mint, vault_owner, _) = token_account(vault)?;
    if vault_owner != vault_authority || &vault_mint != mint.key() {
        return Err(RamphubError::InvalidVenueAccounts.into());
    }
    let bump_seed = [bump];
    let seeds = [
        Seed::from(STUB_MARKET_SEED),
        Seed::from(&id_bytes[..]),
        Seed::from(&bump_seed[..]),
    ];
    create_pda_account(
        admin,
        market,
        core::mem::size_of::<StubMarket>(),
        &ID,
        Signer::from(&seeds[..]),
    )?;
    let mut state = init_mut::<StubMarket>(market, &ID, &account::STUB_MARKET)?;
    state.admin = *admin.key();
    state.collateral_mint = *mint.key();
    state.vault = *vault.key();
    state.market_id = params.market_id;
    state.mark_price = params.mark_price;
    state.price_slot = Clock::get()?.slot;
    state.tick_size = params.tick_size;
    state.liquidity_cap_lots = params.liquidity_cap_lots;
    state.fee_ppm = params.fee_ppm;
    state.max_multiplier = params.max_multiplier;
    state.asset_id = params.asset_id;
    state.maintenance_factor_bps = params.maintenance_factor_bps;
    state.bump = bump;
    state.vault_authority_bump = vault_authority_bump;
    state.base_lot_decimals = params.base_lot_decimals;
    Ok(())
}

/// `[admin (s), stub_market (w)]`
pub fn process_set_price(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: StubSetPriceParams = parse(data)?;
    let [admin, market, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(admin)?;
    let mut state = load_mut::<StubMarket>(market, &ID, &account::STUB_MARKET)?;
    if &state.admin != admin.key() || params.mark_price == 0 {
        return Err(RamphubError::NotAdmin.into());
    }
    state.mark_price = params.mark_price;
    state.price_slot = match params.price_slot {
        Some(slot) => slot,
        None => Clock::get()?.slot,
    };
    Ok(())
}

/// `[admin (s), stub_market (w)]`
pub fn process_set_liquidity(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: StubSetLiquidityParams = parse(data)?;
    let [admin, market, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(admin)?;
    let mut state = load_mut::<StubMarket>(market, &ID, &account::STUB_MARKET)?;
    if &state.admin != admin.key() {
        return Err(RamphubError::NotAdmin.into());
    }
    state.liquidity_cap_lots = params.liquidity_cap_lots;
    Ok(())
}

/// Execute a native stop or take-profit whose trigger the mark price crossed.
/// Anyone may call it, as Phoenix's executor would.
///
/// `[caller (s), stub_market, stub_trader (w)]`
pub fn process_trigger(accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let [caller, market, trader, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(caller)?;
    let market = load::<StubMarket>(market, &ID, &account::STUB_MARKET)?;
    let mut trader = load_mut::<StubTrader>(trader, &ID, &account::STUB_TRADER)?;
    if trader.floor_active == 0 || trader.base_lots == 0 {
        return Err(RamphubError::NothingToDo.into());
    }
    let side = Side::from_u8(trader.floor_side).ok_or(RamphubError::InvalidSide)?;
    let mark = market.mark_price;
    let stop_hit = side.adverse_reached(mark, trader.stop_price);
    let take_profit_hit =
        trader.take_profit_price != 0 && side.favourable_reached(mark, trader.take_profit_price);
    if !stop_hit && !take_profit_hit {
        return Err(RamphubError::NothingToDo.into());
    }
    let lots = trader.floor_size_lots.min(trader.base_lots.unsigned_abs());
    let signed = if trader.base_lots > 0 {
        -(lots as i64)
    } else {
        lots as i64
    };
    let price_per_lot = mark as u128 * market.tick_size as u128;
    let fee = fee_for(lots, price_per_lot, market.fee_ppm);
    trader.apply_fill(signed, price_per_lot, fee);
    trader.floor_active = 0;
    trader.triggered = if stop_hit { 1 } else { 2 };
    Ok(())
}
