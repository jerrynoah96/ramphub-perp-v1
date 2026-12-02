//! Ramphub Perp on-chain program.
//!
//! A policy wraps a Phoenix Perps position in a leverage curve: leverage
//! steps down at price checkpoints as the trade moves against the owner and
//! back up as it moves in their favour, while all collateral stays in the
//! trade. Each policy trades through its own program-owned Phoenix trader
//! (authority PDA `[b"authority", policy]`, isolated subaccount), and a native
//! stop-loss always rests on Phoenix so the floor holds without any crank.
//!
//! Instructions are dispatched on `sha256("global:<name>")[..8]` and take
//! Borsh parameters (see [`params`]). The curve itself lives in the pure
//! `curve-math` crate shared with the TypeScript client.

pub mod checks;
pub mod discriminator;
pub mod engine;
pub mod error;
pub mod events;
pub mod instructions;
pub mod math;
pub mod params;
pub mod pda;
pub mod state;
pub mod venue;

use pinocchio::account_info::AccountInfo;
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;
use pinocchio::{ProgramResult, msg};

use crate::discriminator::instruction as ix;
use crate::error::RamphubError;

#[cfg(all(feature = "phoenix-beta", feature = "stub-venue"))]
compile_error!("the phoenix-beta and stub-venue features are exclusive");

#[cfg(not(feature = "devnet-demo"))]
pinocchio_pubkey::declare_id!("i7AHKM62Pzuxq1sAPQ3dDFVcG441BWxSXoejJcHWPpc");

/// The devnet demo's own program id (`--features devnet-demo`, D-058): the
/// simulated venue on devnet, where Phoenix does not exist. Never mainnet.
#[cfg(feature = "devnet-demo")]
pub const DEVNET_DEMO_ID: &str = "4P8KChwCuzxBiS39RGLYQNtZd3eAGZ4d3Bhp46EqdsrV";
#[cfg(feature = "devnet-demo")]
pinocchio_pubkey::declare_id!(DEVNET_DEMO_ID);

#[cfg(not(feature = "no-entrypoint"))]
pinocchio::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    if program_id != &ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if instruction_data.len() < 8 {
        return Err(RamphubError::InvalidInstruction.into());
    }
    let (tag, data) = instruction_data.split_at(8);
    let tag: [u8; 8] = tag
        .try_into()
        .map_err(|_| RamphubError::InvalidInstruction)?;
    match tag {
        ix::CREATE_POLICY => instructions::create_policy::process(accounts, data),
        ix::REBALANCE => instructions::rebalance::process(accounts, data),
        ix::UPDATE_CURVE => instructions::update_curve::process(accounts, data),
        ix::CLOSE_POLICY => instructions::close_policy::process(accounts, data),
        ix::PARTIAL_CLOSE => instructions::partial_close::process(accounts, data),
        ix::TOP_UP_TIPS => instructions::tips::top_up_tips(accounts, data),
        ix::WITHDRAW_TIPS => instructions::tips::withdraw_tips(accounts, data),
        ix::INITIALIZE_CONFIG => instructions::config::initialize_config(accounts, data),
        ix::UPDATE_CONFIG => instructions::config::update_config(accounts, data),
        ix::SET_ADMIN => instructions::config::set_admin(accounts, data),
        ix::EMIT_EVENT => events::process_emit_event(accounts),
        #[cfg(feature = "stub-venue")]
        ix::STUB_INIT_MARKET => venue::stub::process_init_market(accounts, data),
        #[cfg(feature = "stub-venue")]
        ix::STUB_SET_PRICE => venue::stub::process_set_price(accounts, data),
        #[cfg(feature = "stub-venue")]
        ix::STUB_SET_LIQUIDITY => venue::stub::process_set_liquidity(accounts, data),
        #[cfg(feature = "stub-venue")]
        ix::STUB_TRIGGER => venue::stub::process_trigger(accounts, data),
        _ => {
            msg!("unknown instruction");
            Err(RamphubError::InvalidInstruction.into())
        }
    }
}
