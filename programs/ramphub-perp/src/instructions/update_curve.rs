//! `update_curve` (owner): replace the checkpoints, buffer, band, safety
//! margin, pullback settings, stop and take-profit, validated exactly like
//! `create_policy` against the live market, then rebalance in the same
//! instruction. The curve stays anchored at the original entry price.
//!
//! Accounts:
//!
//! 0. owner (s, w)
//! 1. config
//! 2. policy (w)
//! 3. authority
//! 4. system_program
//! 5. event_authority
//! 6. ramphub program (self)
//!
//! The venue tail (trading mode) follows from index 7.

use curve_math::MarketRisk;
use curve_math::eval::favourable_level;
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::msg;
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use crate::ID;
use crate::checks::{require_signer, require_system_program, require_writable};
use crate::discriminator::account;
use crate::engine::{StepContext, StepMode, fresh_market, step};
use crate::error::{RamphubError, curve_error};
use crate::events::emit;
use crate::instructions::create_policy::{MAX_POLICY_SLIPPAGE_BPS, MIN_SAFETY_MARGIN_BPS};
use crate::params::{UpdateCurveParams, parse};
use crate::pda::{AUTHORITY_SEED, CONFIG_SEED};
use crate::state::config::Config;
use crate::state::policy::{Policy, PolicyStatus};
use crate::state::{load, load_mut};
use crate::venue::{FloorRequest, Venue, VenueMode};

pub fn process(accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let params: UpdateCurveParams = parse(data)?;
    let [
        owner,
        config_info,
        policy_info,
        authority,
        system_program,
        event_authority,
        self_program,
        tail @ ..,
    ] = accounts
    else {
        return Err(RamphubError::InvalidInstruction.into());
    };
    require_signer(owner)?;
    // Pays for the floor order's account if it has to be created.
    require_writable(owner)?;
    require_system_program(system_program)?;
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
    if params.curve.side != policy.side {
        return Err(RamphubError::InvalidSide.into());
    }

    let market = fresh_market(&venue, &clock, max_price_age_slots)?;
    let risk = MarketRisk {
        max_multiplier: market.max_multiplier,
        maintenance_factor_bps: market.maintenance_factor_bps,
    };
    let curve_params = params.curve.to_params(policy.entry_price)?;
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

    let floor_changed = policy.stop_price != curve.stop_price
        || policy.take_profit_price != curve.take_profit_price
        || policy.max_slippage_bps != params.max_slippage_bps;

    // Carry the curve state across the edit conservatively: keep the peak,
    // keep latched step-downs (the buffer releases them against the new
    // checkpoints on evaluation) and re-derive arming from the peak. Up levels
    // refer to the old checkpoints: the new ones start fresh, applied at their
    // prices on the evaluation that follows.
    let mut state = policy.curve_state();
    state.latched_level = state.latched_level.min(curve.adverse_len);
    state.up_level = 0;
    state.up_max = 0;
    state.armed = curve.pullback.is_some() && favourable_level(&curve, state.peak_price) > 0;
    if !state.armed {
        state.pullback_active = false;
    }
    policy.set_curve(&curve);
    policy.set_curve_state(&state);
    policy.max_slippage_bps = params.max_slippage_bps;
    policy.tip_lamports = params.tip_lamports;
    policy.max_multiplier = market.max_multiplier;
    policy.maintenance_factor_bps = market.maintenance_factor_bps;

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
        payer: owner,
        signer: &signer,
        clock: &clock,
        max_price_age_slots,
    };
    let outcome = step(&mut policy, &ctx, StepMode::Owner)?;
    if !outcome.resized && floor_changed {
        let lots = policy.position_base_lots.unsigned_abs();
        if lots > 0 {
            venue.set_floor(
                owner,
                authority,
                &signer,
                FloorRequest::new(&curve, &risk, lots, params.max_slippage_bps)?,
            )?;
        }
    }
    drop(policy);
    emit(
        event_authority,
        self_program,
        event_authority_bump,
        &outcome.event,
    )
}
