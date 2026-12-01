//! PDA seeds and verification helpers.

use pinocchio::account_info::AccountInfo;
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::{Pubkey, create_program_address, find_program_address};

use crate::ID;
use crate::error::RamphubError;

pub const CONFIG_SEED: &[u8] = b"config";
pub const POLICY_SEED: &[u8] = b"policy";
pub const AUTHORITY_SEED: &[u8] = b"authority";
pub const TIP_VAULT_SEED: &[u8] = b"tip_vault";
pub const EVENT_AUTHORITY_SEED: &[u8] = b"__event_authority";
/// Flight onboarder signer PDA (see DECISIONS.md D-007).
pub const ONBOARDER_SEED: &[u8] = b"onboarder";

pub fn config_address() -> (Pubkey, u8) {
    find_program_address(&[CONFIG_SEED], &ID)
}

pub fn policy_address(owner: &Pubkey, policy_id: u64) -> (Pubkey, u8) {
    find_program_address(&[POLICY_SEED, owner, &policy_id.to_le_bytes()], &ID)
}

pub fn authority_address(policy: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[AUTHORITY_SEED, policy], &ID)
}

pub fn tip_vault_address(policy: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[TIP_VAULT_SEED, policy], &ID)
}

pub fn event_authority_address() -> (Pubkey, u8) {
    find_program_address(&[EVENT_AUTHORITY_SEED], &ID)
}

/// Check `account` is the PDA for `seeds` + `bump` (cheap: no bump search).
pub fn verify_with_bump(
    account: &AccountInfo,
    seeds: &[&[u8]],
    bump: u8,
) -> Result<(), ProgramError> {
    let bump_seed = [bump];
    let mut all: [&[u8]; 4] = [&[]; 4];
    if seeds.len() > 3 {
        return Err(RamphubError::InvalidAccountKey.into());
    }
    all[..seeds.len()].copy_from_slice(seeds);
    all[seeds.len()] = &bump_seed;
    let expected = create_program_address(&all[..=seeds.len()], &ID)
        .map_err(|_| RamphubError::InvalidAccountKey)?;
    if account.key() != &expected {
        return Err(RamphubError::InvalidAccountKey.into());
    }
    Ok(())
}

/// Check `account` is the canonical PDA for `seeds`, returning its bump.
pub fn verify(account: &AccountInfo, seeds: &[&[u8]]) -> Result<u8, ProgramError> {
    let (expected, bump) = find_program_address(seeds, &ID);
    if account.key() != &expected {
        return Err(RamphubError::InvalidAccountKey.into());
    }
    Ok(bump)
}
