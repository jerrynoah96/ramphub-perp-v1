//! Crank tips. Each policy has a system-owned PDA vault
//! `[b"tip_vault", policy]` that the owner funds; a permissionless rebalance
//! that resizes the position pays the caller a fixed tip from it. The owner
//! reclaims whatever is left after closing.

use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;

use crate::ID;
use crate::checks::{require_signer, require_system_program, require_writable, vault_rent_minimum};
use crate::discriminator::account;
use crate::error::RamphubError;
use crate::params::{TopUpTipsParams, parse};
use crate::pda::TIP_VAULT_SEED;
use crate::state::load;
use crate::state::policy::{Policy, PolicyStatus};

fn vault_signer_seeds<'a>(policy_key: &'a Pubkey, bump: &'a [u8; 1]) -> [Seed<'a>; 3] {
    [
        Seed::from(TIP_VAULT_SEED),
        Seed::from(policy_key.as_ref()),
        Seed::from(&bump[..]),
    ]
}

/// Pay up to `tip` lamports from the vault to `recipient`, never taking the
/// vault below its rent-exempt minimum. Returns the amount paid (0 when the
/// vault is empty, so cranking still works without a tip).
pub fn pay_tip(
    policy: &Policy,
    policy_key: &Pubkey,
    tip_vault: &AccountInfo,
    recipient: &AccountInfo,
    tip: u64,
) -> Result<u64, ProgramError> {
    crate::pda::verify_with_bump(
        tip_vault,
        &[TIP_VAULT_SEED, policy_key],
        policy.tip_vault_bump,
    )?;
    let balance = tip_vault.lamports();
    let minimum = vault_rent_minimum()?;
    let available = balance.saturating_sub(minimum);
    let amount = tip.min(available);
    if amount == 0 {
        return Ok(0);
    }
    let bump = [policy.tip_vault_bump];
    let seeds = vault_signer_seeds(policy_key, &bump);
    pinocchio_system::instructions::Transfer {
        from: tip_vault,
        to: recipient,
        lamports: amount,
    }
    .invoke_signed(&[Signer::from(&seeds[..])])?;
    Ok(amount)
}

/// Anyone can add lamports to a live policy's tip vault.
///
/// `[funder (s, w), policy, tip_vault (w), system_program]`
pub fn top_up_tips(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: TopUpTipsParams = parse(data)?;
    let [funder, policy_info, tip_vault, system_program, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(funder)?;
    require_writable(tip_vault)?;
    require_system_program(system_program)?;
    let policy = load::<Policy>(policy_info, &ID, &account::POLICY)?;
    crate::pda::verify_with_bump(
        tip_vault,
        &[TIP_VAULT_SEED, policy_info.key()],
        policy.tip_vault_bump,
    )?;
    if policy.status() == Some(PolicyStatus::Closed) {
        return Err(RamphubError::PolicyNotActive.into());
    }
    if params.amount == 0 {
        return Err(RamphubError::InvalidAmount.into());
    }
    let after = tip_vault
        .lamports()
        .checked_add(params.amount)
        .ok_or(RamphubError::MathOverflow)?;
    if after < vault_rent_minimum()? {
        return Err(RamphubError::TipVaultUnderfunded.into());
    }
    pinocchio_system::instructions::Transfer {
        from: funder,
        to: tip_vault,
        lamports: params.amount,
    }
    .invoke()
}

/// The owner reclaims the whole vault after the policy is closed.
///
/// `[owner (s, w), policy, tip_vault (w), system_program]`
pub fn withdraw_tips(accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let [owner, policy_info, tip_vault, system_program, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(owner)?;
    require_writable(owner)?;
    require_writable(tip_vault)?;
    require_system_program(system_program)?;
    let policy = load::<Policy>(policy_info, &ID, &account::POLICY)?;
    if &policy.owner != owner.key() {
        return Err(RamphubError::NotOwner.into());
    }
    if policy.status() != Some(PolicyStatus::Closed) {
        return Err(RamphubError::PolicyNotClosed.into());
    }
    crate::pda::verify_with_bump(
        tip_vault,
        &[TIP_VAULT_SEED, policy_info.key()],
        policy.tip_vault_bump,
    )?;
    let amount = tip_vault.lamports();
    if amount == 0 {
        return Err(RamphubError::NothingToDo.into());
    }
    let bump = [policy.tip_vault_bump];
    let seeds = vault_signer_seeds(policy_info.key(), &bump);
    pinocchio_system::instructions::Transfer {
        from: tip_vault,
        to: owner,
        lamports: amount,
    }
    .invoke_signed(&[Signer::from(&seeds[..])])
}
