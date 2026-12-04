//! `create_policy`: validate the curve, create the policy, fund the tip vault,
//! set up the policy's trader on the venue, deposit collateral, open the
//! starting position and place the native floor and take-profit, all in one
//! instruction so a position never exists without its floor. With a limit
//! price the policy waits instead (`Pending`) and `rebalance` opens it, with
//! its floor, once the mark reaches the limit (D-052).
//!
//! Accounts:
//!
//! 0. owner (s, w)
//! 1. config
//! 2. policy (w), PDA `[b"policy", owner, policy_id]`
//! 3. authority, PDA `[b"authority", policy]`
//! 4. tip_vault (w), PDA `[b"tip_vault", policy]`
//! 5. owner_collateral (w): the owner's USDC token account
//! 6. system_program
//! 7. token_program
//! 8. event_authority
//! 9. ramphub program (self, for event CPIs)
//!
//! The venue tail (funding mode) follows from index 10.

use curve_math::MarketRisk;
use curve_math::eval::initial_state;
use curve_math::rebalance::target_notional;
use curve_math::types::Side;
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::msg;
use pinocchio::program_error::ProgramError;
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use crate::ID;
use crate::checks::{
    create_pda_account, require_owner_collateral, require_signer, require_system_program,
    require_token_program, require_writable, vault_rent_minimum,
};
use crate::discriminator::account;
use crate::engine::fresh_market;
use crate::error::{RamphubError, curve_error};
use crate::events::{StepAction, StepEvent, emit};
use crate::math::{
    cap_position_lots, equity_i64, lots_for_notional, notional, notional_u64, slippage_limit,
};
use crate::params::{CreatePolicyParams, parse};
use crate::pda::{AUTHORITY_SEED, CONFIG_SEED, POLICY_SEED, TIP_VAULT_SEED};
use crate::state::config::Config;
use crate::state::policy::{POLICY_VERSION, Policy, PolicyStatus};
use crate::state::{init_mut, load};
use crate::venue::{FloorRequest, MarketSnapshot, OrderRequest, Venue, VenueMode};

/// Upper bound on the slippage an owner may accept on their own close (10%).
pub const MAX_SLIPPAGE_BPS: u16 = 1_000;

/// Upper bound on a policy's slippage (3%). It bounds every order a
/// permissionless caller can trigger, and such a caller can sandwich its own
/// call up to that bound (REVIEW.md L-6, D-049).
pub const MAX_POLICY_SLIPPAGE_BPS: u16 = 300;

/// Lowest safety margin a policy may use (1%). The curve's safety check
/// prices the position at its marks and ignores fees, funding and the
/// slippage of each resize, so a margin of zero leaves nothing for them
/// (D-060). curve-math accepts any margin up to its maximum.
pub const MIN_SAFETY_MARGIN_BPS: u16 = 100;

pub fn process(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: CreatePolicyParams = parse(data)?;
    let [
        owner,
        config_info,
        policy_info,
        authority,
        tip_vault,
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
    require_writable(policy_info)?;
    require_writable(tip_vault)?;
    require_system_program(system_program)?;
    require_token_program(token_program)?;

    let (max_price_age_slots, event_authority_bump, flight_route) = {
        let config = load::<Config>(config_info, &ID, &account::CONFIG)?;
        crate::pda::verify_with_bump(config_info, &[CONFIG_SEED], config.bump)?;
        if config.new_policies_paused() {
            return Err(RamphubError::NewPoliciesPaused.into());
        }
        (
            config.max_price_age_slots,
            config.event_authority_bump,
            config.flight_route(true),
        )
    };

    if params.collateral == 0 {
        return Err(RamphubError::InvalidAmount.into());
    }
    if params.max_slippage_bps == 0 || params.max_slippage_bps > MAX_POLICY_SLIPPAGE_BPS {
        return Err(RamphubError::SlippageTooHigh.into());
    }
    // Leverage changes only at the owner's marks (D-051).
    if params.curve.band_bps != 0 {
        return Err(RamphubError::BandNotSupported.into());
    }
    if params.curve.safety_margin_bps < MIN_SAFETY_MARGIN_BPS {
        return Err(RamphubError::SafetyMarginTooLow.into());
    }

    // PDAs.
    let id_bytes = params.policy_id.to_le_bytes();
    let policy_bump = crate::pda::verify(policy_info, &[POLICY_SEED, owner.key(), &id_bytes])?;
    let authority_bump = crate::pda::verify(authority, &[AUTHORITY_SEED, policy_info.key()])?;
    let tip_vault_bump = crate::pda::verify(tip_vault, &[TIP_VAULT_SEED, policy_info.key()])?;

    // Venue and collateral account.
    let venue = Venue::load(tail, &params.venue, VenueMode::Funding, flight_route)?;
    let mint = venue.collateral_mint()?;
    require_owner_collateral(owner_collateral, owner.key(), &mint)?;

    // Price and curve validation.
    let clock = Clock::get()?;
    let market = fresh_market(&venue, &clock, max_price_age_slots)?;
    let mark = market.mark_price;
    if mark < params.min_entry_price
        || (params.max_entry_price != 0 && mark > params.max_entry_price)
    {
        return Err(RamphubError::EntryPriceOutOfBounds.into());
    }
    // A limit entry waits for the mark to reach its price, where the curve is
    // anchored; a price the mark has already passed would just fill now
    // (D-052).
    let limit = params.limit_price;
    if limit != 0 {
        let better = if params.curve.side == Side::Long as u8 {
            limit < mark
        } else {
            limit > mark
        };
        if !better {
            return Err(RamphubError::InvalidLimitPrice.into());
        }
    }
    let pending = limit != 0;
    let curve_params = params.curve.to_params(if pending { limit } else { mark })?;
    let risk = MarketRisk {
        max_multiplier: market.max_multiplier,
        maintenance_factor_bps: market.maintenance_factor_bps,
    };
    let curve = match curve_math::validate(&curve_params, &risk) {
        Ok(curve) => curve,
        Err(error) => {
            if let curve_math::CurveError::UnsafeZone(v) = error {
                msg!(&format!(
                    "unsafe zone {}: {}x liquidates at {} (limit {}); highest safe {}x",
                    v.zone_index,
                    v.multiplier,
                    v.liquidation_price,
                    v.required_bound,
                    v.suggested_multiplier
                ));
            }
            return Err(curve_error(error));
        }
    };

    // Policy account.
    let policy_bump_seed = [policy_bump];
    let policy_seeds = [
        Seed::from(POLICY_SEED),
        Seed::from(owner.key().as_ref()),
        Seed::from(&id_bytes[..]),
        Seed::from(&policy_bump_seed[..]),
    ];
    create_pda_account(
        owner,
        policy_info,
        Policy::LEN,
        &ID,
        Signer::from(&policy_seeds[..]),
    )?;

    // Tip vault.
    if params.tip_deposit > 0 {
        let after = tip_vault
            .lamports()
            .checked_add(params.tip_deposit)
            .ok_or(RamphubError::MathOverflow)?;
        if after < vault_rent_minimum()? {
            return Err(RamphubError::TipVaultUnderfunded.into());
        }
        pinocchio_system::instructions::Transfer {
            from: owner,
            to: tip_vault,
            lamports: params.tip_deposit,
        }
        .invoke()?;
    }

    // Trader setup, deposit and opening order, signed by the authority PDA.
    let authority_bump_seed = [authority_bump];
    let authority_seeds = [
        Seed::from(AUTHORITY_SEED),
        Seed::from(policy_info.key().as_ref()),
        Seed::from(&authority_bump_seed[..]),
    ];
    let signer = [Signer::from(&authority_seeds[..])];
    let trader_keys = venue.open_trader(owner, authority, &signer, params.child_subaccount)?;
    venue.deposit(
        owner,
        owner_collateral,
        token_program,
        authority,
        &signer,
        params.collateral,
    )?;

    let state = initial_state(&curve, market.max_multiplier);
    let price_per_lot = market.price_per_lot();
    // A limit entry stops here: the money is in, the position opens when the
    // mark reaches the limit (`rebalance`), and its floor with it.
    let (signed_lots, equity) = if pending {
        (0, venue.position(&market)?.equity)
    } else {
        open_now(
            &venue, &market, &curve, &risk, &params, &state, owner, authority, &signer,
        )?
    };
    let event = {
        let mut policy = init_mut::<Policy>(policy_info, &ID, &account::POLICY)?;
        policy.set_curve(&curve);
        policy.set_curve_state(&state);
        policy.owner = *owner.key();
        policy.market = trader_keys.market;
        policy.parent_trader = trader_keys.parent_trader;
        policy.child_trader = trader_keys.child_trader;
        policy.policy_id = params.policy_id;
        policy.tip_lamports = params.tip_lamports;
        policy.step_counter = 1;
        policy.last_resize_slot = if pending { 0 } else { clock.slot };
        policy.last_update_slot = clock.slot;
        policy.created_at = clock.unix_timestamp;
        policy.collateral_deposited = params.collateral;
        policy.position_base_lots = signed_lots;
        policy.last_equity = equity_i64(equity);
        policy.last_price = mark;
        policy.tick_size = market.tick_size;
        policy.asset_id = market.asset_id;
        policy.max_multiplier = market.max_multiplier;
        policy.maintenance_factor_bps = market.maintenance_factor_bps;
        policy.base_lot_decimals = market.base_lot_decimals;
        policy.max_slippage_bps = params.max_slippage_bps;
        policy.version = POLICY_VERSION;
        policy.bump = policy_bump;
        policy.authority_bump = authority_bump;
        policy.tip_vault_bump = tip_vault_bump;
        policy.status = if pending {
            PolicyStatus::Pending
        } else {
            PolicyStatus::Active
        } as u8;
        StepEvent {
            policy: *policy_info.key(),
            step_index: 1,
            price: mark,
            notional_before: 0,
            notional_after: notional_u64(notional(signed_lots, price_per_lot)),
            base_lots_before: 0,
            base_lots_after: signed_lots,
            equity: equity_i64(equity),
            slot: clock.slot,
            timestamp: clock.unix_timestamp,
            tip_paid: 0,
            multiplier_before: 0,
            multiplier_after: state.effective_multiplier,
            flags: 0,
            action: if pending {
                StepAction::LimitPlaced
            } else {
                StepAction::Open
            } as u8,
            _padding: [0; 5],
        }
    };
    emit(event_authority, self_program, event_authority_bump, &event)
}

/// Open the starting position at the market and place its floor; returns the
/// signed lots filled and the equity after.
#[allow(clippy::too_many_arguments)]
fn open_now(
    venue: &Venue<'_>,
    market: &MarketSnapshot,
    curve: &curve_math::Curve,
    risk: &MarketRisk,
    params: &CreatePolicyParams,
    state: &curve_math::CurveState,
    owner: &AccountInfo,
    authority: &AccountInfo,
    signer: &[Signer],
) -> Result<(i64, i128), ProgramError> {
    let mark = market.mark_price;
    let position = venue.position(market)?;
    let price_per_lot = market.price_per_lot();
    let lots = cap_position_lots(
        lots_for_notional(
            target_notional(position.equity, state.effective_multiplier),
            price_per_lot,
        )?,
        market.max_position_lots,
    );
    if lots == 0 {
        return Err(RamphubError::InvalidAmount.into());
    }
    let buy = curve.side == Side::Long;
    let fill = venue.place_order(
        authority,
        signer,
        OrderRequest {
            buy,
            base_lots: lots,
            limit_price: slippage_limit(mark, buy, params.max_slippage_bps),
            reduce_only: false,
        },
    )?;
    if fill.base_lots == 0 {
        return Err(RamphubError::OrderNotFilled.into());
    }
    venue.set_floor(
        owner,
        authority,
        signer,
        FloorRequest::new(curve, risk, fill.base_lots, params.max_slippage_bps)?,
    )?;
    let equity = venue.position(market)?.equity;

    let signed_lots = if buy {
        fill.base_lots as i64
    } else {
        -(fill.base_lots as i64)
    };
    Ok((signed_lots, equity))
}
