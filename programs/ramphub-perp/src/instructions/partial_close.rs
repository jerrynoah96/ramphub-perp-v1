//! `partial_close` (owner): take part of the trade out (D-053). Sells
//! `share_bps` of the position with a reduce-only order, resizes the native
//! floor to what is left and withdraws the same share of the money to the
//! owner's own token account, so the leverage and the curve stay as they
//! were. If Phoenix lets less leave the trader than that share, less is
//! withdrawn, which only lowers the leverage.
//!
//! Accounts:
//!
//! 0. owner (s, w): pays for the floor order if it has to be re-created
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

use curve_math::types::{BPS_SCALE, Side};
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use crate::ID;
use crate::checks::{
    require_owner_collateral, require_signer, require_system_program, require_token_program,
    require_writable,
};
use crate::discriminator::account;
use crate::engine::fresh_market;
use crate::error::{RamphubError, curve_error};
use crate::events::{StepAction, StepEvent, emit};
use crate::instructions::create_policy::MAX_SLIPPAGE_BPS;
use crate::math::{equity_i64, notional, notional_u64, slippage_limit};
use crate::params::{PartialCloseParams, parse};
use crate::pda::{AUTHORITY_SEED, CONFIG_SEED};
use crate::state::config::Config;
use crate::state::policy::{Policy, PolicyStatus};
use crate::state::{load, load_mut};
use crate::venue::{FloorRequest, OrderRequest, Venue, VenueMode};

pub fn process(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: PartialCloseParams = parse(data)?;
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
    require_writable(owner)?;
    require_system_program(system_program)?;
    require_token_program(token_program)?;
    if params.share_bps == 0 || u32::from(params.share_bps) >= BPS_SCALE {
        return Err(RamphubError::InvalidAmount.into());
    }
    if params.max_slippage_bps == 0 || params.max_slippage_bps > MAX_SLIPPAGE_BPS {
        return Err(RamphubError::SlippageTooHigh.into());
    }

    // Selling only reduces risk: Flight is optional, as for a close.
    let (max_price_age_slots, event_authority_bump, flight_route) = {
        let config = load::<Config>(config_info, &ID, &account::CONFIG)?;
        crate::pda::verify_with_bump(config_info, &[CONFIG_SEED], config.bump)?;
        (
            config.max_price_age_slots,
            config.event_authority_bump,
            config.flight_route(false),
        )
    };

    let venue = Venue::load(tail, &params.venue, VenueMode::Funding, flight_route)?;
    let clock = Clock::get()?;

    let mut policy = load_mut::<Policy>(policy_info, &ID, &account::POLICY)?;
    if &policy.owner != owner.key() {
        return Err(RamphubError::NotOwner.into());
    }
    if policy.status() != Some(PolicyStatus::Active) {
        return Err(RamphubError::PolicyNotActive.into());
    }
    crate::pda::verify_with_bump(
        authority,
        &[AUTHORITY_SEED, policy_info.key()],
        policy.authority_bump,
    )?;
    venue.check_policy(&policy.market, &policy.parent_trader, &policy.child_trader)?;
    // Funds may only ever leave to the owner's own account.
    require_owner_collateral(owner_collateral, &policy.owner, &venue.collateral_mint()?)?;

    let side = policy.side().ok_or(RamphubError::InvalidSide)?;
    let market = fresh_market(&venue, &clock, max_price_age_slots)?;
    let price_per_lot = market.price_per_lot();
    let before = venue.position(&market)?;
    let lots = before.base_lots.unsigned_abs();
    let share = u128::from(params.share_bps);
    let sell = (u128::from(lots) * share / u128::from(BPS_SCALE)) as u64;
    // Something to sell, and something left: otherwise close it instead.
    if sell == 0 || sell >= lots {
        return Err(RamphubError::InvalidAmount.into());
    }

    let authority_bump = [policy.authority_bump];
    let authority_seeds = [
        Seed::from(AUTHORITY_SEED),
        Seed::from(policy_info.key().as_ref()),
        Seed::from(&authority_bump[..]),
    ];
    let signer = [Signer::from(&authority_seeds[..])];

    let buy = side == Side::Short;
    let fill = venue.place_order(
        authority,
        &signer,
        OrderRequest {
            buy,
            base_lots: sell,
            limit_price: slippage_limit(market.mark_price, buy, params.max_slippage_bps),
            reduce_only: true,
        },
    )?;
    // All or nothing, like a close: never a share other than the one asked.
    if fill.base_lots < sell {
        return Err(RamphubError::InsufficientLiquidity.into());
    }
    let left = lots - sell;
    venue.set_floor(
        owner,
        authority,
        &signer,
        FloorRequest::new(
            &policy.curve().map_err(curve_error)?,
            &policy.market_risk(),
            left,
            policy.max_slippage_bps,
        )?,
    )?;

    let equity = venue.position(&market)?.equity.max(0) as u128;
    let wanted = u64::try_from(equity * share / u128::from(BPS_SCALE))
        .map_err(|_| RamphubError::MathOverflow)?;
    let withdrawn =
        venue.withdraw_amount(authority, &signer, owner_collateral, token_program, wanted)?;
    let after = venue.position(&market)?;

    let signed_left = match side {
        Side::Long => left as i64,
        Side::Short => -(left as i64),
    };
    policy.position_base_lots = signed_left;
    // Profit and loss is measured against what is still in the trade.
    policy.collateral_deposited = (u128::from(policy.collateral_deposited)
        * (u128::from(BPS_SCALE) - share)
        / u128::from(BPS_SCALE)) as u64;
    policy.last_equity = equity_i64(after.equity);
    policy.last_price = market.mark_price;
    policy.last_update_slot = clock.slot;
    policy.last_resize_slot = clock.slot;
    policy.step_counter = policy
        .step_counter
        .checked_add(1)
        .ok_or(RamphubError::MathOverflow)?;
    let event = StepEvent {
        policy: *policy_info.key(),
        step_index: policy.step_counter,
        price: market.mark_price,
        notional_before: notional_u64(notional(before.base_lots, price_per_lot)),
        notional_after: notional_u64(notional(signed_left, price_per_lot)),
        base_lots_before: before.base_lots,
        base_lots_after: signed_left,
        // What reached the owner's wallet.
        equity: i64::try_from(withdrawn).unwrap_or(i64::MAX),
        slot: clock.slot,
        timestamp: clock.unix_timestamp,
        tip_paid: 0,
        multiplier_before: policy.effective_multiplier,
        multiplier_after: policy.effective_multiplier,
        flags: 0,
        action: StepAction::PartialClose as u8,
        _padding: [0; 5],
    };
    drop(policy);
    emit(event_authority, self_program, event_authority_bump, &event)
}
