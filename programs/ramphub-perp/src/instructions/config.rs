//! Global configuration: `initialize_config`, `update_config`, `set_admin`.
//!
//! None of these instructions take a policy, a Phoenix account, a token
//! account or a tip vault, so the admin key can never move user funds.

use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::pubkey::{Pubkey, find_program_address};

use crate::ID;
use crate::checks::{create_pda_account, require_signer, require_system_program, require_writable};
use crate::discriminator::account;
use crate::error::RamphubError;
use crate::params::{InitializeConfigParams, UpdateConfigParams, parse};
use crate::pda::{CONFIG_SEED, EVENT_AUTHORITY_SEED};
use crate::state::config::{
    CONFIG_VERSION, Config, MAX_FLIGHT_FEE_BPS, MAX_MAX_PRICE_AGE_SLOTS, MIN_MAX_PRICE_AGE_SLOTS,
};
use crate::state::{init_mut, load_mut};

pub const BPF_LOADER_UPGRADEABLE: Pubkey =
    pinocchio_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
/// Bincode layout of `UpgradeableLoaderState::ProgramData`: u32 tag (3), u64
/// slot, `Option<Pubkey>` upgrade authority.
const PROGRAM_DATA_TAG: u32 = 3;
const PROGRAM_DATA_AUTHORITY_OFFSET: usize = 12;

fn validate_settings(max_price_age_slots: u64, flight_fee_bps: u16) -> ProgramResult {
    if !(MIN_MAX_PRICE_AGE_SLOTS..=MAX_MAX_PRICE_AGE_SLOTS).contains(&max_price_age_slots) {
        return Err(RamphubError::InvalidConfig.into());
    }
    if flight_fee_bps > MAX_FLIGHT_FEE_BPS {
        return Err(RamphubError::FeeTooHigh.into());
    }
    Ok(())
}

/// The signer must be the program's upgrade authority, so the config cannot
/// be front-run after deployment.
fn require_upgrade_authority(program_data: &AccountInfo, admin: &Pubkey) -> ProgramResult {
    let (expected, _) = find_program_address(&[&ID], &BPF_LOADER_UPGRADEABLE);
    if program_data.key() != &expected || !program_data.is_owned_by(&BPF_LOADER_UPGRADEABLE) {
        return Err(RamphubError::InvalidAccountKey.into());
    }
    let data = program_data.try_borrow_data()?;
    if data.len() < PROGRAM_DATA_AUTHORITY_OFFSET + 33
        || u32::from_le_bytes([data[0], data[1], data[2], data[3]]) != PROGRAM_DATA_TAG
        || data[PROGRAM_DATA_AUTHORITY_OFFSET] != 1
        || &data[PROGRAM_DATA_AUTHORITY_OFFSET + 1..PROGRAM_DATA_AUTHORITY_OFFSET + 33]
            != admin.as_ref()
    {
        return Err(RamphubError::NotAdmin.into());
    }
    Ok(())
}

/// `[admin (s,w), config (w), program_data, system_program]`
pub fn initialize_config(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: InitializeConfigParams = parse(data)?;
    let [admin, config, program_data, system_program, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(admin)?;
    require_writable(config)?;
    require_system_program(system_program)?;
    require_upgrade_authority(program_data, admin.key())?;
    validate_settings(params.max_price_age_slots, params.flight_fee_bps)?;

    let bump = crate::pda::verify(config, &[CONFIG_SEED])?;
    let (_, event_authority_bump) = find_program_address(&[EVENT_AUTHORITY_SEED], &ID);
    let bump_seed = [bump];
    let seeds = [Seed::from(CONFIG_SEED), Seed::from(&bump_seed[..])];
    create_pda_account(admin, config, Config::LEN, &ID, Signer::from(&seeds[..]))?;

    let mut state = init_mut::<Config>(config, &ID, &account::CONFIG)?;
    state.admin = *admin.key();
    state.flight_builder_authority = params.flight_builder_authority;
    state.flight_builder_trader_account = params.flight_builder_trader_account;
    state.max_price_age_slots = params.max_price_age_slots;
    state.flight_fee_bps = params.flight_fee_bps;
    state.flight_enabled = u8::from(params.flight_enabled);
    state.version = CONFIG_VERSION;
    state.bump = bump;
    state.event_authority_bump = event_authority_bump;
    Ok(())
}

/// `[admin (s), config (w)]`
pub fn update_config(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: UpdateConfigParams = parse(data)?;
    let [admin, config, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(admin)?;
    validate_settings(params.max_price_age_slots, params.flight_fee_bps)?;
    let mut state = load_mut::<Config>(config, &ID, &account::CONFIG)?;
    crate::pda::verify_with_bump(config, &[CONFIG_SEED], state.bump)?;
    if &state.admin != admin.key() {
        return Err(RamphubError::NotAdmin.into());
    }
    state.flight_builder_authority = params.flight_builder_authority;
    state.flight_builder_trader_account = params.flight_builder_trader_account;
    state.max_price_age_slots = params.max_price_age_slots;
    state.flight_fee_bps = params.flight_fee_bps;
    state.flight_enabled = u8::from(params.flight_enabled);
    state.new_policies_paused = u8::from(params.new_policies_paused);
    Ok(())
}

/// Hand the admin role to a new key. Both keys must sign.
///
/// `[admin (s), new_admin (s), config (w)]`
pub fn set_admin(accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let [admin, new_admin, config, ..] = accounts else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(admin)?;
    require_signer(new_admin)?;
    let mut state = load_mut::<Config>(config, &ID, &account::CONFIG)?;
    crate::pda::verify_with_bump(config, &[CONFIG_SEED], state.bump)?;
    if &state.admin != admin.key() {
        return Err(RamphubError::NotAdmin.into());
    }
    state.admin = *new_admin.key();
    Ok(())
}
