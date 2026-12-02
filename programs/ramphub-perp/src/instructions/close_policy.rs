//! `close_policy` (owner): close the position with a reduce-only order,
//! cancel the resting floor and take-profit, withdraw every unit of collateral
//! to the owner's own token account and mark the policy closed. Works without
//! any crank having run, and after the native stop or take-profit already
//! closed the position. Calling it again on a closed policy only collects
//! collateral that arrived later (a queued venue withdrawal, D-017).
//!
//! Accounts:
//!
//! 0. owner (s, w)
//! 1. config
//! 2. policy (w)
//! 3. authority
//! 4. owner_collateral (w): must be a USDC account owned by the policy owner
//! 5. system_program
//! 6. token_program
//! 7. event_authority
//! 8. ramphub program (self)
//!
//! The venue tail (funding mode) follows from index 9.

use curve_math::types::Side;
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use crate::ID;
use crate::checks::{
    require_owner_collateral, require_signer, require_system_program, require_token_program,
};
use crate::discriminator::account;
use crate::error::RamphubError;
use crate::events::{StepAction, StepEvent, emit};
use crate::instructions::create_policy::MAX_SLIPPAGE_BPS;
use crate::math::{notional, notional_u64, slippage_limit};
use crate::params::{ClosePolicyParams, parse};
use crate::pda::{AUTHORITY_SEED, CONFIG_SEED};
use crate::state::config::Config;
use crate::state::policy::{Policy, PolicyStatus};
use crate::state::{load, load_mut};
use crate::venue::{OrderRequest, Venue, VenueMode};

pub fn process(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: ClosePolicyParams = parse(data)?;
    let [
        owner,
        config_info,
        policy_info,
        authority,
        owner_collateral,
        system_program,
        token_program,
        event_authority,
        self_program,
        tail @ ..,
    ] = accounts
    else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(owner)?;
    require_system_program(system_program)?;
    require_token_program(token_program)?;
    if params.max_slippage_bps == 0 || params.max_slippage_bps > MAX_SLIPPAGE_BPS {
        return Err(RamphubError::SlippageTooHigh.into());
    }

    // Flight is optional here: closing must never depend on the builder.
    let (event_authority_bump, flight_route) = {
        let config = load::<Config>(config_info, &ID, &account::CONFIG)?;
        crate::pda::verify_with_bump(config_info, &[CONFIG_SEED], config.bump)?;
        (config.event_authority_bump, config.flight_route(false))
    };

    let venue = Venue::load(tail, &params.venue, VenueMode::Funding, flight_route)?;
    let clock = Clock::get()?;

    let mut policy = load_mut::<Policy>(policy_info, &ID, &account::POLICY)?;
    if &policy.owner != owner.key() {
        return Err(RamphubError::NotOwner.into());
    }
    let already_closed = policy.status() == Some(PolicyStatus::Closed);
    crate::pda::verify_with_bump(
        authority,
        &[AUTHORITY_SEED, policy_info.key()],
        policy.authority_bump,
    )?;
    venue.check_policy(&policy.market, &policy.parent_trader, &policy.child_trader)?;
    // Funds may only ever leave to the owner's own account.
    require_owner_collateral(owner_collateral, &policy.owner, &venue.collateral_mint()?)?;

    let side = policy.side().ok_or(RamphubError::InvalidSide)?;
    let authority_bump = [policy.authority_bump];
    let authority_seeds = [
        Seed::from(AUTHORITY_SEED),
        Seed::from(policy_info.key().as_ref()),
        Seed::from(&authority_bump[..]),
    ];
    let signer = [Signer::from(&authority_seeds[..])];

    // `(price, lots before, notional before, forwarded)` for the receipt.
    let (price, base_lots_before, notional_before, withdrawal) = if venue.market_active() {
        let market = venue.market_snapshot()?;
        let position = venue.position(&market)?;
        let lots = position.base_lots.unsigned_abs();
        let notional_before = notional(position.base_lots, market.price_per_lot());
        if already_closed && lots > 0 {
            return Err(RamphubError::PositionStillOpen.into());
        }
        if lots > 0 {
            let buy = side == Side::Short;
            let fill = venue.place_order(
                authority,
                &signer,
                OrderRequest {
                    buy,
                    base_lots: lots,
                    limit_price: slippage_limit(market.mark_price, buy, params.max_slippage_bps),
                    reduce_only: true,
                },
            )?;
            if fill.base_lots < lots {
                return Err(RamphubError::InsufficientLiquidity.into());
            }
        }
        if !already_closed {
            venue.cancel_floor(authority, &signer)?;
        }
        let withdrawal = venue.withdraw_all(authority, &signer, owner_collateral, token_program)?;
        (
            market.mark_price,
            position.base_lots,
            notional_before,
            withdrawal,
        )
    } else {
        // Phoenix closed the market (REVIEW.md M-3). It settles positions
        // before tombstoning a market, so with nothing left in this policy's
        // asset the collateral leaves without trading or touching the floor.
        if venue.settled_lots(policy.asset_id)? != 0 {
            return Err(RamphubError::PositionStillOpen.into());
        }
        let withdrawal = venue.withdraw_all(authority, &signer, owner_collateral, token_program)?;
        (policy.last_price, 0, 0, withdrawal)
    };
    let withdrawn = withdrawal.forwarded;
    if already_closed && withdrawn == 0 {
        return Err(if withdrawal.pending {
            RamphubError::WithdrawalPending
        } else {
            RamphubError::NothingToDo
        }
        .into());
    }

    policy.status = PolicyStatus::Closed as u8;
    policy.position_base_lots = 0;
    policy.last_equity = i64::try_from(withdrawn).unwrap_or(i64::MAX);
    policy.last_price = price;
    policy.last_update_slot = clock.slot;
    policy.step_counter = policy
        .step_counter
        .checked_add(1)
        .ok_or(RamphubError::MathOverflow)?;
    let event = StepEvent {
        policy: *policy_info.key(),
        step_index: policy.step_counter,
        price,
        notional_before: notional_u64(notional_before),
        notional_after: 0,
        base_lots_before,
        base_lots_after: 0,
        equity: policy.last_equity,
        slot: clock.slot,
        timestamp: clock.unix_timestamp,
        tip_paid: 0,
        multiplier_before: policy.effective_multiplier,
        multiplier_after: 0,
        flags: 0,
        action: if already_closed {
            StepAction::Withdraw as u8
        } else {
            StepAction::Close as u8
        },
        _padding: [0; 5],
    };
    drop(policy);
    emit(event_authority, self_program, event_authority_bump, &event)
}
