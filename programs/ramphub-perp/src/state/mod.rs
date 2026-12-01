//! Account layouts. All accounts are fixed-size, zero-copy `Pod` structs that
//! start with an eight-byte discriminator and are 8-byte aligned.

pub mod config;
pub mod policy;

use bytemuck::Pod;
use pinocchio::account_info::{AccountInfo, Ref, RefMut};
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;

use crate::error::RamphubError;

/// Borrow `account` as a `T` after checking owner, size and discriminator.
pub fn load<'a, T: Pod>(
    account: &'a AccountInfo,
    owner: &Pubkey,
    discriminator: &[u8; 8],
) -> Result<Ref<'a, T>, ProgramError> {
    if !account.is_owned_by(owner) {
        return Err(RamphubError::InvalidAccountOwner.into());
    }
    let data = account.try_borrow_data()?;
    if data.len() != core::mem::size_of::<T>() || data[..8] != discriminator[..] {
        return Err(RamphubError::InvalidAccountData.into());
    }
    Ok(Ref::map(data, |bytes| bytemuck::from_bytes::<T>(bytes)))
}

/// Mutably borrow `account` as a `T` after the same checks as [`load`].
pub fn load_mut<'a, T: Pod>(
    account: &'a AccountInfo,
    owner: &Pubkey,
    discriminator: &[u8; 8],
) -> Result<RefMut<'a, T>, ProgramError> {
    if !account.is_owned_by(owner) {
        return Err(RamphubError::InvalidAccountOwner.into());
    }
    if !account.is_writable() {
        return Err(RamphubError::InvalidAccountData.into());
    }
    let data = account.try_borrow_mut_data()?;
    if data.len() != core::mem::size_of::<T>() || data[..8] != discriminator[..] {
        return Err(RamphubError::InvalidAccountData.into());
    }
    Ok(RefMut::map(data, |bytes| {
        bytemuck::from_bytes_mut::<T>(bytes)
    }))
}

/// Mutably borrow a freshly allocated (zeroed) account and stamp its
/// discriminator.
pub fn init_mut<'a, T: Pod>(
    account: &'a AccountInfo,
    owner: &Pubkey,
    discriminator: &[u8; 8],
) -> Result<RefMut<'a, T>, ProgramError> {
    if !account.is_owned_by(owner) {
        return Err(RamphubError::InvalidAccountOwner.into());
    }
    let mut data = account.try_borrow_mut_data()?;
    if data.len() != core::mem::size_of::<T>() || data.iter().any(|b| *b != 0) {
        return Err(RamphubError::InvalidAccountData.into());
    }
    data[..8].copy_from_slice(discriminator);
    Ok(RefMut::map(data, |bytes| {
        bytemuck::from_bytes_mut::<T>(bytes)
    }))
}
