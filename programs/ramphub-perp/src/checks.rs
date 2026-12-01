//! Account validation and small CPI helpers shared by instructions.

use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::Signer;
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::rent::Rent;

use crate::error::RamphubError;

pub fn require_signer(account: &AccountInfo) -> ProgramResult {
    if !account.is_signer() {
        return Err(RamphubError::MissingSigner.into());
    }
    Ok(())
}

pub fn require_writable(account: &AccountInfo) -> ProgramResult {
    if !account.is_writable() {
        return Err(RamphubError::InvalidAccountData.into());
    }
    Ok(())
}

pub fn require_key(account: &AccountInfo, expected: &Pubkey) -> ProgramResult {
    if account.key() != expected {
        return Err(RamphubError::InvalidAccountKey.into());
    }
    Ok(())
}

pub fn require_system_program(account: &AccountInfo) -> ProgramResult {
    require_key(account, &pinocchio_system::ID)
}

pub fn require_token_program(account: &AccountInfo) -> ProgramResult {
    require_key(account, &pinocchio_token::ID)
}

/// Read an SPL token account's `(mint, owner, amount)` after checking it is
/// owned by the token program.
pub fn token_account(account: &AccountInfo) -> Result<(Pubkey, Pubkey, u64), ProgramError> {
    if !account.is_owned_by(&pinocchio_token::ID) {
        return Err(RamphubError::InvalidCollateralAccount.into());
    }
    let token = pinocchio_token::state::TokenAccount::from_account_info(account)
        .map_err(|_| RamphubError::InvalidCollateralAccount)?;
    Ok((*token.mint(), *token.owner(), token.amount()))
}

/// The owner's collateral account must hold `mint` and belong to `owner`.
pub fn require_owner_collateral(
    account: &AccountInfo,
    owner: &Pubkey,
    mint: &Pubkey,
) -> ProgramResult {
    let (account_mint, account_owner, _) = token_account(account)?;
    if &account_mint != mint || &account_owner != owner {
        return Err(RamphubError::InvalidCollateralAccount.into());
    }
    require_writable(account)
}

/// Create a program-owned PDA account funded by `payer`.
pub fn create_pda_account(
    payer: &AccountInfo,
    account: &AccountInfo,
    space: usize,
    owner: &Pubkey,
    signer: Signer,
) -> ProgramResult {
    if account.lamports() != 0 || !account.data_is_empty() {
        return Err(RamphubError::InvalidAccountData.into());
    }
    let lamports = Rent::get()?.minimum_balance(space);
    pinocchio_system::instructions::CreateAccount {
        from: payer,
        to: account,
        lamports,
        space: space as u64,
        owner,
    }
    .invoke_signed(&[signer])
}

/// Rent-exempt minimum for a zero-data system account (the tip vault).
pub fn vault_rent_minimum() -> Result<u64, ProgramError> {
    Ok(Rent::get()?.minimum_balance(0))
}
