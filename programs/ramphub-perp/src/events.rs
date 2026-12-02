//! Step receipts, emitted as events.
//!
//! A `StepReceipt` PDA per step would cost about 0.0017 SOL of rent each, paid
//! from the owner's tip vault, which is too expensive for small positions that
//! can take dozens of steps (DECISIONS.md D-012). Instead every step is emitted
//! as an event through a self-CPI: the program invokes its own `emit_event`
//! instruction signed by the `[b"__event_authority"]` PDA, so the event lands in
//! the transaction's inner instructions where it cannot be truncated by the log
//! limit even when Phoenix logs heavily.

use bytemuck::{Pod, Zeroable};
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::cpi::invoke_signed;
use pinocchio::instruction::{AccountMeta, Instruction, Seed, Signer};

use crate::ID;
use crate::discriminator::{event, instruction};
use crate::error::RamphubError;
use crate::pda::EVENT_AUTHORITY_SEED;

/// What a step did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum StepAction {
    Open = 0,
    StepDown = 1,
    StepUp = 2,
    BandRebalance = 3,
    PullbackCap = 4,
    PullbackRelease = 5,
    PeakUpdate = 6,
    FloorHit = 7,
    TakeProfitHit = 8,
    Close = 9,
    CurveUpdate = 10,
    /// Collateral collected after close (a queued Phoenix withdrawal).
    Withdraw = 11,
    /// A limit entry placed: collateral deposited, no position yet (D-052).
    LimitPlaced = 12,
    /// The owner took out part of the trade: `equity` is what was withdrawn
    /// to their wallet (D-053).
    PartialClose = 13,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, Pod, Zeroable, PartialEq, Eq)]
pub struct StepEvent {
    pub policy: [u8; 32],
    pub step_index: u64,
    /// Mark price used, in ticks.
    pub price: u64,
    pub notional_before: u64,
    pub notional_after: u64,
    pub base_lots_before: i64,
    pub base_lots_after: i64,
    /// Equity after the step, in quote lots.
    pub equity: i64,
    pub slot: u64,
    pub timestamp: i64,
    pub tip_paid: u64,
    pub multiplier_before: u32,
    pub multiplier_after: u32,
    /// curve-math evaluation flags.
    pub flags: u16,
    pub action: u8,
    pub _padding: [u8; 5],
}

const _: () = assert!(core::mem::size_of::<StepEvent>() == 128);

pub const EVENT_DATA_LEN: usize = 16 + core::mem::size_of::<StepEvent>();

/// Emit `event` through a self-CPI.
pub fn emit(
    event_authority: &AccountInfo,
    self_program: &AccountInfo,
    event_authority_bump: u8,
    event: &StepEvent,
) -> ProgramResult {
    if self_program.key() != &ID {
        return Err(RamphubError::InvalidAccountKey.into());
    }
    let mut data = [0u8; EVENT_DATA_LEN];
    data[..8].copy_from_slice(&instruction::EMIT_EVENT);
    data[8..16].copy_from_slice(&event::STEP);
    data[16..].copy_from_slice(bytemuck::bytes_of(event));
    let metas = [AccountMeta::readonly_signer(event_authority.key())];
    let ix = Instruction {
        program_id: &ID,
        accounts: &metas,
        data: &data,
    };
    let bump = [event_authority_bump];
    let seeds = [Seed::from(EVENT_AUTHORITY_SEED), Seed::from(&bump[..])];
    let signer = Signer::from(&seeds[..]);
    invoke_signed(&ix, &[event_authority], &[signer])
}

/// Handler for the self-CPI: only accepts calls signed by the event authority,
/// so nobody can forge events from outside the program.
pub fn process_emit_event(accounts: &[AccountInfo]) -> ProgramResult {
    let [event_authority, ..] = accounts else {
        return Err(RamphubError::InvalidEventAuthority.into());
    };
    if !event_authority.is_signer() {
        return Err(RamphubError::InvalidEventAuthority.into());
    }
    crate::pda::verify(event_authority, &[EVENT_AUTHORITY_SEED])
        .map_err(|_| RamphubError::InvalidEventAuthority)?;
    Ok(())
}
