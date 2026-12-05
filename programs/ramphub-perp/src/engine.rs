//! One curve step against the venue. Shared by `rebalance` (permissionless)
//! and `update_curve` (owner).

use curve_math::eval::{CurveState, Evaluation, evaluate, flags};
use curve_math::rebalance::{ResizeInputs, plan_resize_at_marks, target_notional};
use curve_math::safety::safe_multiplier_at;
use curve_math::types::Side;
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::Signer;
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;
use pinocchio::sysvars::clock::Clock;

use crate::error::{RamphubError, curve_error};
use crate::events::{StepAction, StepEvent};
use crate::math::{
    MAX_MARK_DIVERGENCE_BPS, cap_position_lots, equity_i64, lots_for_notional, notional,
    notional_u64, permissionless_slippage_bps, reference_price, slippage_limit, within_bps,
};
use crate::state::policy::{Policy, PolicyStatus};
use crate::venue::{FloorRequest, MarketSnapshot, OrderRequest, Venue};

/// Who is driving the step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepMode {
    /// Anyone; a no-op is an error so it cannot be used to grief.
    Permissionless,
    /// The owner after editing the curve; always persists.
    Owner,
    /// Anyone, without trading: records the observed state when Phoenix
    /// refuses the resize, keeping the multiplier on record so the resize
    /// stays due (REVIEW.md L-4). A call that records nothing is an error.
    RecordOnly,
}

pub struct StepContext<'a, 'b> {
    pub policy_key: &'b Pubkey,
    pub venue: &'b Venue<'a>,
    pub authority: &'a AccountInfo,
    /// Pays rent for any venue account the floor orders need.
    pub payer: &'a AccountInfo,
    pub signer: &'b [Signer<'b, 'b>],
    pub clock: &'b Clock,
    pub max_price_age_slots: u64,
}

pub struct StepOutcome {
    pub action: StepAction,
    pub resized: bool,
    pub event: StepEvent,
    /// `(filled, requested)` base lots of the resize; the tip is paid in
    /// proportion, so splitting a resize into partial fills earns no more
    /// than one tip (REVIEW.md L-2).
    pub fill_share: (u64, u64),
}

/// Read the mark price and reject it when stale.
/// Refuse a permissionless step on a mark the outside spot prices do not
/// confirm: more than [`MAX_MARK_DIVERGENCE_BPS`] from their median, or no
/// fresh outside price at all (D-064).
fn confirm_mark(market: &MarketSnapshot, ctx: &StepContext<'_, '_>) -> ProgramResult {
    match reference_price(&market.spot_prices, ctx.clock.slot, ctx.max_price_age_slots) {
        Some(reference) if within_bps(market.mark_price, reference, MAX_MARK_DIVERGENCE_BPS) => {
            Ok(())
        }
        _ => Err(RamphubError::PriceUnconfirmed.into()),
    }
}

pub fn fresh_market(
    venue: &Venue<'_>,
    clock: &Clock,
    max_price_age_slots: u64,
) -> Result<MarketSnapshot, ProgramError> {
    let market = venue.market_snapshot()?;
    if market.mark_price == 0 || clock.slot.saturating_sub(market.price_slot) > max_price_age_slots
    {
        return Err(RamphubError::StalePrice.into());
    }
    Ok(market)
}

fn signed_lots(side: Side, lots: u64) -> i64 {
    match side {
        Side::Long => lots as i64,
        Side::Short => -(lots as i64),
    }
}

/// Pick the receipt action for an evaluation.
pub fn classify(evaluation: &Evaluation, previous_multiplier: u32, resized: bool) -> StepAction {
    let multiplier = evaluation.multiplier;
    if evaluation.flags & flags::PULLBACK_CAP != 0 && multiplier <= previous_multiplier {
        return StepAction::PullbackCap;
    }
    if evaluation.flags & flags::PULLBACK_RELEASE != 0 && multiplier >= previous_multiplier {
        return StepAction::PullbackRelease;
    }
    if multiplier < previous_multiplier {
        return StepAction::StepDown;
    }
    if multiplier > previous_multiplier {
        return StepAction::StepUp;
    }
    if resized {
        StepAction::BandRebalance
    } else {
        StepAction::PeakUpdate
    }
}

/// Evaluate the curve at the current mark price and resize if needed.
pub fn step(
    policy: &mut Policy,
    ctx: &StepContext<'_, '_>,
    mode: StepMode,
) -> Result<StepOutcome, ProgramError> {
    if policy.status() == Some(PolicyStatus::Pending) {
        return match mode {
            StepMode::Permissionless => open_at_limit(policy, ctx),
            // Nothing to record before it opens; edits wait until then.
            StepMode::RecordOnly => Err(RamphubError::NothingToDo.into()),
            StepMode::Owner => Err(RamphubError::PolicyNotActive.into()),
        };
    }
    if policy.status() != Some(PolicyStatus::Active) {
        return Err(RamphubError::PolicyNotActive.into());
    }
    let side = policy.side().ok_or(RamphubError::InvalidSide)?;
    let market = fresh_market(ctx.venue, ctx.clock, ctx.max_price_age_slots)?;
    let mark = market.mark_price;
    let price_per_lot = market.price_per_lot();
    let position = ctx.venue.position(&market)?;
    let state = policy.curve_state();
    let lots_before = position.base_lots;
    let notional_before = notional(lots_before, price_per_lot);

    let mut event = StepEvent {
        policy: *ctx.policy_key,
        price: mark,
        notional_before: notional_u64(notional_before),
        base_lots_before: lots_before,
        multiplier_before: state.effective_multiplier,
        slot: ctx.clock.slot,
        timestamp: ctx.clock.unix_timestamp,
        ..StepEvent::default()
    };

    // The native stop or take-profit already closed the position: record it
    // and hand control to the owner.
    if lots_before == 0 {
        let action = if policy.take_profit_price != 0
            && side.favourable_reached(mark, policy.take_profit_price)
        {
            StepAction::TakeProfitHit
        } else {
            StepAction::FloorHit
        };
        policy.status = PolicyStatus::Closing as u8;
        policy.position_base_lots = 0;
        policy.last_equity = equity_i64(position.equity);
        policy.last_price = mark;
        policy.last_update_slot = ctx.clock.slot;
        event.action = action as u8;
        event.multiplier_after = state.effective_multiplier;
        event.equity = equity_i64(position.equity);
        return finish(policy, event, action, false, (0, 0));
    }
    if (side == Side::Long) != (lots_before > 0) {
        return Err(RamphubError::InvalidVenueAccounts.into());
    }
    if mode == StepMode::RecordOnly {
        confirm_mark(&market, ctx)?;
        return record_only(policy, &market, &state, position.equity, ctx.clock, event);
    }

    // At or past the stop with the position still open: the native floor did
    // not fill (a gap past its execution bound, or no executor). Close it here
    // with the policy's normal slippage bound.
    if side.adverse_reached(mark, policy.stop_price) {
        return close_past_trigger(
            policy,
            ctx,
            side,
            mark,
            lots_before,
            &market,
            event,
            StepAction::FloorHit,
        );
    }
    // The same at or past the take-profit: the native take-profit missed (a
    // gap past its slippage bound), and the owner asked to be out here
    // (REVIEW.md L-5).
    if policy.take_profit_price != 0 && side.favourable_reached(mark, policy.take_profit_price) {
        return close_past_trigger(
            policy,
            ctx,
            side,
            mark,
            lots_before,
            &market,
            event,
            StepAction::TakeProfitHit,
        );
    }

    // Closing past a trigger above does not wait for confirmation: the
    // native orders act on the same mark, and getting out comes first.
    if mode == StepMode::Permissionless {
        confirm_mark(&market, ctx)?;
    }
    let curve = policy.curve().map_err(curve_error)?;
    let max_multiplier = market.max_multiplier.min(policy.max_multiplier);
    let evaluation = evaluate(&curve, &state, mark, max_multiplier);
    // Only the owner's marks change the position (D-051): a checkpoint, the
    // recovery buffer or the pullback rule changed the multiplier. Between
    // marks the position is left as it is.
    let plan = plan_resize_at_marks(&ResizeInputs {
        previous_multiplier: state.effective_multiplier,
        multiplier: evaluation.multiplier,
        equity: position.equity,
        current_notional: notional_before,
        band_bps: policy.band_bps,
        min_order_notional: price_per_lot,
    });

    let current_lots = lots_before.unsigned_abs();
    let mut lots_after = current_lots;
    let mut resized = false;
    let mut fill_share = (0, 0);
    if let Some(plan) = plan {
        // Nothing trims the position between marks, so size it no larger than
        // what survives to the zone's next adverse boundary from here
        // (D-051). On a validated curve this binds only after a late crank,
        // an edit or a pullback release far from where the zone was checked.
        let safe = safe_multiplier_at(
            &curve,
            &policy.market_risk(),
            &evaluation.state,
            mark,
            evaluation.multiplier,
        )
        .map_err(curve_error)?;
        let target_notional = if safe < evaluation.multiplier {
            target_notional(position.equity, safe)
        } else {
            plan.target_notional
        };
        let target_lots = cap_position_lots(
            lots_for_notional(target_notional, price_per_lot)?,
            market.max_position_lots,
        );
        if target_lots != current_lots {
            if policy.last_resize_slot == ctx.clock.slot {
                return Err(RamphubError::AlreadyResizedThisSlot.into());
            }
            let reduce = target_lots < current_lots;
            let lots = target_lots.abs_diff(current_lots);
            let buy = (side == Side::Long) != reduce;
            // A caller who picks the moment can sandwich the order: bound
            // what that can cost the owner by their equity, not just by price
            // (D-059). The owner's own edit keeps the policy's bound.
            let slippage_bps = match mode {
                StepMode::Owner => policy.max_slippage_bps,
                StepMode::Permissionless | StepMode::RecordOnly => permissionless_slippage_bps(
                    policy.max_slippage_bps,
                    position.equity,
                    u128::from(lots).saturating_mul(price_per_lot),
                ),
            };
            let fill = ctx.venue.place_order(
                ctx.authority,
                ctx.signer,
                OrderRequest {
                    buy,
                    base_lots: lots,
                    limit_price: slippage_limit(mark, buy, slippage_bps),
                    reduce_only: reduce,
                },
            )?;
            if fill.base_lots == 0 {
                return Err(RamphubError::OrderNotFilled.into());
            }
            lots_after = if reduce {
                current_lots - fill.base_lots
            } else {
                current_lots + fill.base_lots
            };
            // Keep the native floor sized to the full new position.
            ctx.venue.set_floor(
                ctx.payer,
                ctx.authority,
                ctx.signer,
                FloorRequest::new(
                    &curve,
                    &policy.market_risk(),
                    lots_after,
                    policy.max_slippage_bps,
                )?,
            )?;
            policy.last_resize_slot = ctx.clock.slot;
            resized = true;
            fill_share = (fill.base_lots, lots);
        }
    }

    if !resized && mode == StepMode::Permissionless && !evaluation.state_changed(&state) {
        return Err(RamphubError::NothingToDo.into());
    }

    let equity_after = if resized {
        ctx.venue.position(&market)?.equity
    } else {
        position.equity
    };
    // A partly filled resize keeps the previous multiplier on record, so the
    // next rebalance sees the change again and finishes it (REVIEW.md L-3).
    let mut next_state = evaluation.state;
    if fill_share.0 < fill_share.1 {
        next_state.effective_multiplier = state.effective_multiplier;
    }
    policy.set_curve_state(&next_state);
    policy.position_base_lots = signed_lots(side, lots_after);
    policy.last_equity = equity_i64(equity_after);
    policy.last_price = mark;
    policy.last_update_slot = ctx.clock.slot;

    let action = match mode {
        StepMode::Owner => StepAction::CurveUpdate,
        StepMode::Permissionless | StepMode::RecordOnly => {
            classify(&evaluation, state.effective_multiplier, resized)
        }
    };
    event.action = action as u8;
    event.flags = evaluation.flags;
    event.multiplier_after = evaluation.multiplier;
    event.base_lots_after = signed_lots(side, lots_after);
    event.notional_after = notional_u64(notional(event.base_lots_after, price_per_lot));
    event.equity = equity_i64(equity_after);
    finish(policy, event, action, resized, fill_share)
}

/// A limit entry (D-052): once the mark reaches the limit price (the policy's
/// entry), open the position with the leverage the curve gives there, no worse
/// than the limit and within the policy's slippage, place its floor and make
/// the policy active. Before that, or past the stop (the owner should cancel),
/// there is nothing to do.
fn open_at_limit(
    policy: &mut Policy,
    ctx: &StepContext<'_, '_>,
) -> Result<StepOutcome, ProgramError> {
    let side = policy.side().ok_or(RamphubError::InvalidSide)?;
    let market = fresh_market(ctx.venue, ctx.clock, ctx.max_price_age_slots)?;
    let mark = market.mark_price;
    let limit = policy.entry_price;
    let reached = match side {
        Side::Long => mark <= limit,
        Side::Short => mark >= limit,
    };
    if !reached || side.adverse_reached(mark, policy.stop_price) {
        return Err(RamphubError::NothingToDo.into());
    }
    confirm_mark(&market, ctx)?;
    let position = ctx.venue.position(&market)?;
    if position.base_lots != 0 {
        return Err(RamphubError::InvalidVenueAccounts.into());
    }
    let curve = policy.curve().map_err(curve_error)?;
    let risk = policy.market_risk();
    let state = policy.curve_state();
    let max_multiplier = market.max_multiplier.min(policy.max_multiplier);
    let evaluation = evaluate(&curve, &state, mark, max_multiplier);
    let safe = safe_multiplier_at(
        &curve,
        &risk,
        &evaluation.state,
        mark,
        evaluation.multiplier,
    )
    .map_err(curve_error)?;
    let price_per_lot = market.price_per_lot();
    let lots = cap_position_lots(
        lots_for_notional(target_notional(position.equity, safe), price_per_lot)?,
        market.max_position_lots,
    );
    if lots == 0 {
        return Err(RamphubError::InvalidAmount.into());
    }
    let buy = side == Side::Long;
    // No worse than the limit, nor than the slippage allows from the mark;
    // anyone may open it, so the slippage is bounded by equity (D-059).
    let slippage_bps = permissionless_slippage_bps(
        policy.max_slippage_bps,
        position.equity,
        u128::from(lots).saturating_mul(price_per_lot),
    );
    let bound = slippage_limit(mark, buy, slippage_bps);
    let limit_price = if buy {
        bound.min(limit)
    } else {
        bound.max(limit)
    };
    let fill = ctx.venue.place_order(
        ctx.authority,
        ctx.signer,
        OrderRequest {
            buy,
            base_lots: lots,
            limit_price,
            reduce_only: false,
        },
    )?;
    if fill.base_lots == 0 {
        return Err(RamphubError::OrderNotFilled.into());
    }
    ctx.venue.set_floor(
        ctx.payer,
        ctx.authority,
        ctx.signer,
        FloorRequest::new(&curve, &risk, fill.base_lots, policy.max_slippage_bps)?,
    )?;
    let equity = ctx.venue.position(&market)?.equity;
    let signed = signed_lots(side, fill.base_lots);
    policy.set_curve_state(&evaluation.state);
    policy.status = PolicyStatus::Active as u8;
    policy.position_base_lots = signed;
    policy.last_equity = equity_i64(equity);
    policy.last_price = mark;
    policy.last_update_slot = ctx.clock.slot;
    policy.last_resize_slot = ctx.clock.slot;
    let event = StepEvent {
        policy: *ctx.policy_key,
        price: mark,
        notional_after: notional_u64(notional(signed, price_per_lot)),
        base_lots_after: signed,
        multiplier_after: evaluation.multiplier,
        equity: equity_i64(equity),
        flags: evaluation.flags,
        action: StepAction::Open as u8,
        slot: ctx.clock.slot,
        timestamp: ctx.clock.unix_timestamp,
        ..StepEvent::default()
    };
    finish(
        policy,
        event,
        StepAction::Open,
        true,
        (fill.base_lots, lots),
    )
}

/// Persist what the curve observed at the mark (peak, arming, latch, pullback
/// and up levels) without trading. The multiplier on record is kept: it is
/// what the position is sized for, and keeping it leaves the resize due for
/// the next rebalance.
fn record_only(
    policy: &mut Policy,
    market: &MarketSnapshot,
    state: &CurveState,
    equity: i128,
    clock: &Clock,
    mut event: StepEvent,
) -> Result<StepOutcome, ProgramError> {
    let curve = policy.curve().map_err(curve_error)?;
    let max_multiplier = market.max_multiplier.min(policy.max_multiplier);
    let evaluation = evaluate(&curve, state, market.mark_price, max_multiplier);
    let mut next_state = evaluation.state;
    next_state.effective_multiplier = state.effective_multiplier;
    if next_state == *state {
        return Err(RamphubError::NothingToDo.into());
    }
    policy.set_curve_state(&next_state);
    policy.last_equity = equity_i64(equity);
    policy.last_price = market.mark_price;
    policy.last_update_slot = clock.slot;
    event.action = StepAction::PeakUpdate as u8;
    event.flags = evaluation.flags;
    event.multiplier_after = state.effective_multiplier;
    event.base_lots_after = event.base_lots_before;
    event.notional_after = event.notional_before;
    event.equity = equity_i64(equity);
    finish(policy, event, StepAction::PeakUpdate, false, (0, 0))
}

/// Close the whole position with a reduce-only order, past the stop or the
/// take-profit (`closed`). Fully closed: the trigger is recorded as hit and
/// the owner takes over. Partly filled (thin book): the remainder keeps a
/// native floor and the next step tries again.
#[allow(clippy::too_many_arguments)]
fn close_past_trigger(
    policy: &mut Policy,
    ctx: &StepContext<'_, '_>,
    side: Side,
    mark: u64,
    lots_before: i64,
    market: &MarketSnapshot,
    mut event: StepEvent,
    closed: StepAction,
) -> Result<StepOutcome, ProgramError> {
    if policy.last_resize_slot == ctx.clock.slot {
        return Err(RamphubError::AlreadyResizedThisSlot.into());
    }
    let current_lots = lots_before.unsigned_abs();
    let buy = side == Side::Short;
    let fill = ctx.venue.place_order(
        ctx.authority,
        ctx.signer,
        OrderRequest {
            buy,
            base_lots: current_lots,
            limit_price: slippage_limit(mark, buy, policy.max_slippage_bps),
            reduce_only: true,
        },
    )?;
    if fill.base_lots == 0 {
        return Err(RamphubError::OrderNotFilled.into());
    }
    let lots_after = current_lots - fill.base_lots;
    let action = if lots_after == 0 {
        ctx.venue.cancel_floor(ctx.authority, ctx.signer)?;
        policy.status = PolicyStatus::Closing as u8;
        closed
    } else {
        ctx.venue.set_floor(
            ctx.payer,
            ctx.authority,
            ctx.signer,
            FloorRequest::new(
                &policy.curve().map_err(curve_error)?,
                &policy.market_risk(),
                lots_after,
                policy.max_slippage_bps,
            )?,
        )?;
        StepAction::StepDown
    };
    let equity = ctx.venue.position(market)?.equity;
    let price_per_lot = market.price_per_lot();
    policy.position_base_lots = signed_lots(side, lots_after);
    policy.last_equity = equity_i64(equity);
    policy.last_price = mark;
    policy.last_update_slot = ctx.clock.slot;
    policy.last_resize_slot = ctx.clock.slot;
    event.action = action as u8;
    event.multiplier_after = policy.effective_multiplier;
    event.base_lots_after = policy.position_base_lots;
    event.notional_after = notional_u64(notional(event.base_lots_after, price_per_lot));
    event.equity = equity_i64(equity);
    finish(policy, event, action, true, (fill.base_lots, current_lots))
}

fn finish(
    policy: &mut Policy,
    mut event: StepEvent,
    action: StepAction,
    resized: bool,
    fill_share: (u64, u64),
) -> Result<StepOutcome, ProgramError> {
    policy.step_counter = policy
        .step_counter
        .checked_add(1)
        .ok_or(RamphubError::MathOverflow)?;
    event.step_index = policy.step_counter;
    Ok(StepOutcome {
        action,
        resized,
        event,
        fill_share,
    })
}
