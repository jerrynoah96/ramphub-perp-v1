//! `rebalance`: permissionless. Reads the Phoenix mark price (rejecting stale
//! data), updates peak, latch and pullback state, and resizes the position when
//! the band rules require it. A resize pays the caller the policy's fixed tip;
//! a state-only update succeeds without a tip; a call that changes nothing
//! fails with `NothingToDo`. At most one resize per policy per slot.
//! `record_only` persists the state without trading, for when Phoenix refuses
//! the resize; it never changes the multiplier on record.
//!
//! Accounts:
//!
//! 0. caller (s, w): receives the tip
//! 1. config
//! 2. policy (w)
//! 3. authority
//! 4. tip_vault (w)
//! 5. system_program
//! 6. event_authority
//! 7. ramphub program (self)
//!
//! The venue tail (trading mode) follows from index 8.

use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use crate::ID;
use crate::checks::{require_signer, require_system_program, require_writable};
use crate::discriminator::account;
use crate::engine::{StepContext, StepMode, step};
use crate::error::RamphubError;
use crate::events::emit;
use crate::params::{RebalanceParams, parse};
use crate::pda::{AUTHORITY_SEED, CONFIG_SEED};
use crate::state::config::Config;
use crate::state::policy::Policy;
use crate::state::{load, load_mut};
use crate::venue::{Venue, VenueMode};

use super::tips::pay_tip;

pub fn process(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: RebalanceParams = parse(data)?;
    let [
        caller,
        config_info,
        policy_info,
        authority,
        tip_vault,
        system_program,
        event_authority,
        self_program,
        tail @ ..,
    ] = accounts
    else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(caller)?;
    require_writable(caller)?;
    require_writable(tip_vault)?;
    require_system_program(system_program)?;

    let (max_price_age_slots, event_authority_bump, flight_route) = {
        let config = load::<Config>(config_info, &ID, &account::CONFIG)?;
        crate::pda::verify_with_bump(config_info, &[CONFIG_SEED], config.bump)?;
        (
            config.max_price_age_slots,
            config.event_authority_bump,
            config.flight_route(true),
        )
    };

    let venue = Venue::load(tail, &params.venue, VenueMode::Trading, flight_route)?;
    let clock = Clock::get()?;

    let mut policy = load_mut::<Policy>(policy_info, &ID, &account::POLICY)?;
    crate::pda::verify_with_bump(
        authority,
        &[AUTHORITY_SEED, policy_info.key()],
        policy.authority_bump,
    )?;
    venue.check_policy(&policy.market, &policy.parent_trader, &policy.child_trader)?;

    let authority_bump = [policy.authority_bump];
    let authority_seeds = [
        Seed::from(AUTHORITY_SEED),
        Seed::from(policy_info.key().as_ref()),
        Seed::from(&authority_bump[..]),
    ];
    let signer = [Signer::from(&authority_seeds[..])];
    let ctx = StepContext {
        policy_key: policy_info.key(),
        venue: &venue,
        authority,
        payer: caller,
        signer: &signer,
        clock: &clock,
        max_price_age_slots,
    };
    let mode = if params.record_only {
        StepMode::RecordOnly
    } else {
        StepMode::Permissionless
    };
    let mut outcome = step(&mut policy, &ctx, mode)?;

    if outcome.resized {
        // In proportion to the share of the resize that filled.
        let (filled, requested) = outcome.fill_share;
        let tip = if requested == 0 {
            0
        } else {
            (u128::from(policy.tip_lamports) * u128::from(filled.min(requested))
                / u128::from(requested)) as u64
        };
        outcome.event.tip_paid = pay_tip(&policy, policy_info.key(), tip_vault, caller, tip)?;
    }
    drop(policy);
    emit(
        event_authority,
        self_program,
        event_authority_bump,
        &outcome.event,
    )
}
