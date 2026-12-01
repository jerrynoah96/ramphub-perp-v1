//! Phoenix Perps venue (CPI through `phoenix-rise`).
//!
//! Milestone 3 keeps this as an interface-only placeholder: every call fails
//! with `VenueUnavailable`, so a default build can never be mistaken for a
//! working Phoenix integration. Milestone 4 replaces the bodies with the real
//! CPIs described in DECISIONS.md D-006 to D-010.

use borsh::{BorshDeserialize, BorshSerialize};
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::Signer;
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;

use super::{
    Fill, FloorRequest, MarketSnapshot, OrderRequest, PositionSnapshot, TraderKeys, VenueMode,
};
use crate::error::RamphubError;

/// Venue-specific instruction parameters.
#[derive(Clone, Debug, Default, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct VenueParams {
    /// Number of Phoenix global trader index accounts in the tail.
    pub global_trader_index_count: u8,
    /// Number of Phoenix active trader buffer accounts in the tail.
    pub active_trader_buffer_count: u8,
}

pub struct Venue<'a> {
    market: &'a AccountInfo,
}

fn unavailable<T>() -> Result<T, ProgramError> {
    Err(RamphubError::VenueUnavailable.into())
}

impl<'a> Venue<'a> {
    pub fn load(
        tail: &'a [AccountInfo],
        _params: &VenueParams,
        _mode: VenueMode,
    ) -> Result<Self, ProgramError> {
        let [market, ..] = tail else {
            return Err(RamphubError::InvalidVenueAccounts.into());
        };
        Ok(Self { market })
    }

    pub fn check_policy(&self, _market: &Pubkey, _child_trader: &Pubkey) -> ProgramResult {
        unavailable()
    }

    pub fn market_key(&self) -> &Pubkey {
        self.market.key()
    }

    pub fn collateral_mint(&self) -> Result<Pubkey, ProgramError> {
        unavailable()
    }

    pub fn market_snapshot(&self) -> Result<MarketSnapshot, ProgramError> {
        unavailable()
    }

    pub fn position(&self, _market: &MarketSnapshot) -> Result<PositionSnapshot, ProgramError> {
        unavailable()
    }

    pub fn open_trader(
        &self,
        _payer: &AccountInfo,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
    ) -> Result<TraderKeys, ProgramError> {
        unavailable()
    }

    pub fn deposit(
        &self,
        _owner: &AccountInfo,
        _owner_collateral: &AccountInfo,
        _token_program: &AccountInfo,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        _amount: u64,
    ) -> ProgramResult {
        unavailable()
    }

    pub fn place_order(
        &self,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        _request: OrderRequest,
    ) -> Result<Fill, ProgramError> {
        unavailable()
    }

    pub fn set_floor(
        &self,
        _payer: &AccountInfo,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        _request: FloorRequest,
    ) -> ProgramResult {
        unavailable()
    }

    pub fn cancel_floor(
        &self,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
    ) -> ProgramResult {
        unavailable()
    }

    pub fn withdraw_all(
        &self,
        _authority: &AccountInfo,
        _authority_signer: &[Signer],
        _owner_collateral: &AccountInfo,
        _token_program: &AccountInfo,
    ) -> Result<u64, ProgramError> {
        unavailable()
    }
}
