//! Per-zone curve safety.
//!
//! Leverage steps down at each checkpoint, so safety is checked per zone
//! rather than against the stop alone. For every zone (written for a long,
//! mirrored for a short):
//!
//! * the position is assumed to be sized at the zone's multiplier `m` at the
//!   zone's most favourable price `S`, with leverage already drifted to the edge
//!   of the rebalancing band, `L = m * (1 + band)`;
//! * its liquidation price under Phoenix's margin model is
//!   `S * (1 - 1/L) / (1 - mmr)`, where `mmr` is the maintenance margin as a
//!   fraction of notional (`risk_factor / max_leverage`);
//! * that price must sit at least `safety_margin` beyond the zone's next
//!   adverse boundary `A` (the next down checkpoint, the stop for the deepest
//!   zone, or the zone's own lower edge for an up zone):
//!   `liquidation <= A * (1 - safety_margin)`.
//!
//! The most favourable price `S` is the far edge of the zone: the recovery
//! threshold `P * (1 + buffer)` for a down zone (a latched multiplier persists
//! up to there), the next up checkpoint for the start and up zones, or the
//! take-profit for the last zone. A start zone with no far edge (no up
//! checkpoint and no take-profit) is sized at the entry price, where the
//! position opens, so it is still checked against its adverse boundary. The
//! last up zone with no take-profit is checked in relative form: a gap of
//! `safety_margin` from any price must not reach liquidation; its adverse
//! boundary is its own near edge, where a step up sizes it, so the two forms
//! agree there.
//!
//! A curve with no checkpoints at all never changes its multiplier, so its
//! position is sized only where it opens: its one zone is checked at the
//! entry price even when a take-profit bounds it (D-051).
//!
//! The program resizes only at the owner's marks (D-051), so nothing trims a
//! position between marks. A resize can still land at a price beyond where a
//! zone was checked: in a zone without a far edge, after a late crank, a
//! curve edit or a pullback release at a new peak. [`safe_multiplier_at`]
//! caps such a resize so its liquidation still sits past the zone's adverse
//! boundary by the safety margin (REVIEW.md H-1).
//!
//! Every comparison is an exact integer cross-multiplication, so the Rust and
//! TypeScript implementations agree bit for bit.

use crate::curve::Curve;
use crate::error::CurveError;
use crate::eval::CurveState;
use crate::types::{
    BPS_SCALE, MAX_CHECKPOINTS, MAX_MULTIPLIER, MIN_MULTIPLIER, MULTIPLIER_SCALE, SUGGESTION_STEP,
    Side, release_threshold,
};

/// Phoenix market risk parameters relevant to curve safety.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarketRisk {
    /// Market maximum leverage in multiplier units (`1500` = 15x).
    pub max_multiplier: u32,
    /// Maintenance margin as a share of initial margin, in bps
    /// (Phoenix `risk_factors[0]`, 5000 on mainnet).
    pub maintenance_factor_bps: u16,
}

impl MarketRisk {
    fn validate(&self) -> Result<(), CurveError> {
        if self.max_multiplier < MIN_MULTIPLIER
            || self.max_multiplier > MAX_MULTIPLIER
            || u32::from(self.maintenance_factor_bps) >= BPS_SCALE
        {
            return Err(CurveError::InvalidMarketRisk);
        }
        Ok(())
    }

    /// Maintenance margin rate as a fraction `num / den` of notional.
    fn mmr(&self) -> (u128, u128) {
        let num = MULTIPLIER_SCALE as u128 * self.maintenance_factor_bps as u128;
        let den = BPS_SCALE as u128 * self.max_multiplier as u128;
        (num, den)
    }
}

/// Kind of zone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ZoneKind {
    /// Below (long) / above (short) the `level`-th down checkpoint (1-based).
    Down { level: u8 },
    /// Between the innermost checkpoints, at the start multiplier.
    Start,
    /// At or beyond the `level`-th up checkpoint (1-based).
    Up { level: u8 },
}

/// One zone of the curve.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Zone {
    /// Position in the list ordered from most adverse to most favourable.
    pub index: u8,
    pub kind: ZoneKind,
    pub multiplier: u32,
    /// Lower price edge of the zone (0 when unbounded below).
    pub low: u64,
    /// Upper price edge of the zone (`u64::MAX` when unbounded above).
    pub high: u64,
    /// Most favourable price used for sizing, `None` when unbounded.
    pub sizing_price: Option<u64>,
    /// The next adverse boundary: next down checkpoint, the stop, or the zone's
    /// own edge for an up zone.
    pub adverse_boundary: u64,
}

/// Fixed-capacity list of zones (at most `2 * MAX_CHECKPOINTS + 1`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ZoneList {
    zones: [Zone; 2 * MAX_CHECKPOINTS + 1],
    len: u8,
}

impl ZoneList {
    pub fn as_slice(&self) -> &[Zone] {
        &self.zones[..usize::from(self.len)]
    }
}

/// Details of a zone that fails the safety check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ZoneViolation {
    pub zone_index: u8,
    pub kind: ZoneKind,
    pub multiplier: u32,
    pub low: u64,
    pub high: u64,
    /// Most favourable price used for sizing (`0` for an unbounded zone).
    pub sizing_price: u64,
    pub adverse_boundary: u64,
    /// Liquidation price at the sizing price (`0` for an unbounded zone).
    pub liquidation_price: u64,
    /// Worst allowed liquidation price (`0` for an unbounded zone).
    pub required_bound: u64,
    /// Highest multiplier (0.1x steps) that passes for this zone, `0` if none.
    pub suggested_multiplier: u32,
}

/// Enumerate the zones of a curve, from most adverse to most favourable.
pub fn zones(curve: &Curve) -> ZoneList {
    let side = curve.side;
    let empty = Zone {
        index: 0,
        kind: ZoneKind::Start,
        multiplier: 0,
        low: 0,
        high: 0,
        sizing_price: None,
        adverse_boundary: 0,
    };
    let mut list = ZoneList {
        zones: [empty; 2 * MAX_CHECKPOINTS + 1],
        len: 0,
    };
    let adverse = curve.adverse();
    let favourable = curve.favourable();
    let take_profit = (curve.take_profit_price != 0).then_some(curve.take_profit_price);
    let mut push =
        |kind: ZoneKind, multiplier: u32, near: u64, far_edge: Option<u64>, sizing: Option<u64>| {
            let (low, high) = match side {
                Side::Long => (near, far_edge.unwrap_or(u64::MAX)),
                Side::Short => (far_edge.unwrap_or(0), near),
            };
            let index = list.len;
            list.zones[usize::from(index)] = Zone {
                index,
                kind,
                multiplier,
                low,
                high,
                sizing_price: sizing,
                adverse_boundary: near,
            };
            list.len += 1;
        };

    // Down zones, deepest first.
    for level in (1..=adverse.len()).rev() {
        let checkpoint = adverse[level - 1];
        let next_adverse = if level < adverse.len() {
            adverse[level].price
        } else {
            curve.stop_price
        };
        let sizing = release_threshold(side, checkpoint.price, curve.recovery_buffer_bps);
        push(
            ZoneKind::Down { level: level as u8 },
            checkpoint.multiplier,
            next_adverse,
            Some(checkpoint.price),
            Some(sizing),
        );
    }

    // Start zone.
    let start_near = adverse.first().map_or(curve.stop_price, |c| c.price);
    let start_far = favourable.first().map(|c| c.price).or(take_profit);
    // With no far edge, the position is at least sized where it opens. With
    // no checkpoints at all the multiplier never changes, so it is sized only
    // there (D-051).
    let start_sizing = if adverse.is_empty() && favourable.is_empty() {
        Some(curve.entry_price)
    } else {
        start_far.or(Some(curve.entry_price))
    };
    push(
        ZoneKind::Start,
        curve.start_multiplier,
        start_near,
        start_far,
        start_sizing,
    );

    // Up zones, closest first.
    for level in 1..=favourable.len() {
        let checkpoint = favourable[level - 1];
        let far = if level < favourable.len() {
            Some(favourable[level].price)
        } else {
            take_profit
        };
        push(
            ZoneKind::Up { level: level as u8 },
            checkpoint.multiplier,
            checkpoint.price,
            far,
            far,
        );
    }
    list
}

/// Leverage including band drift as the fraction `num / den`.
fn drifted_leverage(multiplier: u32, band_bps: u16) -> (u128, u128) {
    let num = multiplier as u128 * (BPS_SCALE as u128 + band_bps as u128);
    let den = MULTIPLIER_SCALE as u128 * BPS_SCALE as u128;
    (num, den)
}

/// Exact safety predicate for one zone at multiplier `multiplier`.
pub fn zone_safe(
    side: Side,
    zone: &Zone,
    multiplier: u32,
    band_bps: u16,
    margin_bps: u16,
    risk: &MarketRisk,
) -> Result<bool, CurveError> {
    let (l_num, l_den) = drifted_leverage(multiplier, band_bps);
    let (mmr_num, mmr_den) = risk.mmr();
    let bps = BPS_SCALE as u128;
    let margin = margin_bps as u128;
    let a = zone.adverse_boundary as u128;
    let overflow = CurveError::ArithmeticOverflow;
    match side {
        Side::Long => {
            if l_num <= l_den {
                // Leverage <= 1: a long cannot be liquidated above zero.
                return Ok(true);
            }
            let maintenance_room = mmr_den.checked_sub(mmr_num).ok_or(overflow)?;
            let leverage_part = (l_num - l_den)
                .checked_mul(mmr_den)
                .and_then(|v| v.checked_mul(bps))
                .ok_or(overflow)?;
            let allowance = bps
                .checked_sub(margin)
                .and_then(|v| v.checked_mul(l_num))
                .and_then(|v| v.checked_mul(maintenance_room))
                .ok_or(overflow)?;
            match zone.sizing_price {
                Some(s) => {
                    let lhs = (s as u128).checked_mul(leverage_part).ok_or(overflow)?;
                    let rhs = a.checked_mul(allowance).ok_or(overflow)?;
                    Ok(lhs <= rhs)
                }
                None => Ok(leverage_part <= allowance),
            }
        }
        Side::Short => {
            let leverage_part = (l_num + l_den)
                .checked_mul(mmr_den)
                .and_then(|v| v.checked_mul(bps))
                .ok_or(overflow)?;
            let requirement = (bps + margin)
                .checked_mul(l_num)
                .and_then(|v| v.checked_mul(mmr_den + mmr_num))
                .ok_or(overflow)?;
            match zone.sizing_price {
                Some(s) => {
                    let lhs = (s as u128).checked_mul(leverage_part).ok_or(overflow)?;
                    let rhs = a.checked_mul(requirement).ok_or(overflow)?;
                    Ok(lhs >= rhs)
                }
                None => Ok(leverage_part >= requirement),
            }
        }
    }
}

/// Liquidation price of a position at leverage `multiplier * (1 + band)` sized
/// at `sizing_price`, rounded toward the position (conservative).
pub fn liquidation_price(
    side: Side,
    sizing_price: u64,
    multiplier: u32,
    band_bps: u16,
    risk: &MarketRisk,
) -> Result<u64, CurveError> {
    let (l_num, l_den) = drifted_leverage(multiplier, band_bps);
    let (mmr_num, mmr_den) = risk.mmr();
    let s = sizing_price as u128;
    let overflow = CurveError::ArithmeticOverflow;
    let value = match side {
        Side::Long => {
            if l_num <= l_den {
                return Ok(0);
            }
            let num = s
                .checked_mul(l_num - l_den)
                .and_then(|v| v.checked_mul(mmr_den))
                .ok_or(overflow)?;
            let den = l_num
                .checked_mul(mmr_den.checked_sub(mmr_num).ok_or(overflow)?)
                .ok_or(overflow)?;
            num.div_ceil(den)
        }
        Side::Short => {
            let num = s
                .checked_mul(l_num + l_den)
                .and_then(|v| v.checked_mul(mmr_den))
                .ok_or(overflow)?;
            let den = l_num.checked_mul(mmr_den + mmr_num).ok_or(overflow)?;
            num / den
        }
    };
    u64::try_from(value).map_err(|_| overflow)
}

/// Worst execution price for the native stop (REVIEW.md M-4): the tighter of
/// `floor_slippage_bps` past the stop and the liquidation price of the least
/// leveraged position the curve can hold there, sized at the stop itself.
///
/// A position reaching the stop was last sized at the stop or on its
/// favourable side, at one of the curve's multipliers (any of them: with no
/// crank running, the last sizing may be the start or an up zone's). Between
/// resizes its leverage may sit up to the band below that multiplier, and lot
/// rounding a little lower; a fall to the stop only raises it. So its true
/// liquidation price is at or beyond the one computed here, with the lowest
/// multiplier reduced by the band and 1% more. Past that price the position
/// is past liquidation and a fill returns nothing to the owner, so refusing
/// such fills costs nothing and removes the room to sandwich the stop down
/// to the wide gap bound.
pub fn stop_execution_bound(
    curve: &Curve,
    risk: &MarketRisk,
    floor_slippage_bps: u16,
) -> Result<u64, CurveError> {
    let side = curve.side;
    let stop = curve.stop_price;
    let bps = BPS_SCALE as u128;
    let slippage = floor_slippage_bps as u128;
    let gap_bound = match side {
        Side::Long => (stop as u128 * bps.saturating_sub(slippage)).div_ceil(bps),
        Side::Short => stop as u128 * (bps + slippage) / bps,
    };
    let gap_bound = u64::try_from(gap_bound).map_err(|_| CurveError::ArithmeticOverflow)?;
    // The lowest leverage a position at the stop can have.
    let mut lowest = curve
        .adverse()
        .iter()
        .chain(curve.favourable())
        .map(|c| c.multiplier)
        .fold(curve.start_multiplier, u32::min);
    if let Some(pullback) = curve.pullback {
        lowest = lowest.min(pullback.multiplier);
    }
    lowest = lowest.min(risk.max_multiplier);
    let slack = u32::from(curve.band_bps) + 100;
    let lowest =
        (lowest as u64 * u64::from(BPS_SCALE.saturating_sub(slack)) / u64::from(BPS_SCALE)) as u32;
    let liquidation = liquidation_price(side, stop, lowest, 0, risk)?;
    Ok(match side {
        Side::Long => gap_bound.max(liquidation),
        Side::Short => gap_bound.min(liquidation),
    })
}

/// Worst allowed liquidation price for a zone's adverse boundary.
pub fn required_bound(side: Side, adverse_boundary: u64, margin_bps: u16) -> u64 {
    let a = adverse_boundary as u128;
    let bps = BPS_SCALE as u128;
    let margin = margin_bps as u128;
    let value = match side {
        Side::Long => a * bps.saturating_sub(margin) / bps,
        Side::Short => (a * (bps + margin)).div_ceil(bps),
    };
    value.min(u64::MAX as u128) as u64
}

/// Highest multiplier, at most `multiplier`, for a position sized now at
/// `price` in the zone `state` applies: its liquidation must stay past the
/// zone's adverse boundary by the safety margin. For a validated curve this
/// is `multiplier` everywhere inside a zone with a far edge; it binds only
/// where a zone was not checked at `price` (see the module docs). Below the
/// smallest multiplier nothing is safer, so that is the floor.
pub fn safe_multiplier_at(
    curve: &Curve,
    risk: &MarketRisk,
    state: &CurveState,
    price: u64,
    multiplier: u32,
) -> Result<u32, CurveError> {
    let kind = if state.latched_level > 0 {
        ZoneKind::Down {
            level: state.latched_level,
        }
    } else if state.up_level > 0 {
        ZoneKind::Up {
            level: state.up_level,
        }
    } else {
        ZoneKind::Start
    };
    let list = zones(curve);
    let Some(zone) = list.as_slice().iter().find(|zone| zone.kind == kind) else {
        return Ok(multiplier);
    };
    let at_price = Zone {
        sizing_price: Some(price),
        ..*zone
    };
    let (band, margin) = (curve.band_bps, curve.safety_margin_bps);
    if zone_safe(curve.side, &at_price, multiplier, band, margin, risk)? {
        return Ok(multiplier);
    }
    let suggested = suggest_multiplier(curve.side, &at_price, band, margin, risk)?;
    Ok(suggested.max(MIN_MULTIPLIER).min(multiplier))
}

/// Highest multiplier in 0.1x steps that keeps `zone` safe, `0` if none.
pub fn suggest_multiplier(
    side: Side,
    zone: &Zone,
    band_bps: u16,
    margin_bps: u16,
    risk: &MarketRisk,
) -> Result<u32, CurveError> {
    let cap = risk.max_multiplier.min(MAX_MULTIPLIER);
    if !zone_safe(side, zone, MIN_MULTIPLIER, band_bps, margin_bps, risk)? {
        return Ok(0);
    }
    // Binary search over steps k where multiplier = MIN + k * STEP.
    let mut lo = 0u32; // known safe
    let mut hi = (cap - MIN_MULTIPLIER) / SUGGESTION_STEP; // candidate upper bound
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let candidate = MIN_MULTIPLIER + mid * SUGGESTION_STEP;
        if zone_safe(side, zone, candidate, band_bps, margin_bps, risk)? {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    Ok(MIN_MULTIPLIER + lo * SUGGESTION_STEP)
}

fn violation(curve: &Curve, zone: &Zone, risk: &MarketRisk) -> Result<ZoneViolation, CurveError> {
    let side = curve.side;
    let (liquidation, required) = match zone.sizing_price {
        Some(s) => (
            liquidation_price(side, s, zone.multiplier, curve.band_bps, risk)?,
            required_bound(side, zone.adverse_boundary, curve.safety_margin_bps),
        ),
        None => (0, 0),
    };
    Ok(ZoneViolation {
        zone_index: zone.index,
        kind: zone.kind,
        multiplier: zone.multiplier,
        low: zone.low,
        high: zone.high,
        sizing_price: zone.sizing_price.unwrap_or(0),
        adverse_boundary: zone.adverse_boundary,
        liquidation_price: liquidation,
        required_bound: required,
        suggested_multiplier: suggest_multiplier(
            side,
            zone,
            curve.band_bps,
            curve.safety_margin_bps,
            risk,
        )?,
    })
}

/// Check every multiplier against the market maximum and every zone against
/// the liquidation rule. Returns the first problem found, scanning zones from
/// the most adverse.
pub fn validate_safety(curve: &Curve, risk: &MarketRisk) -> Result<(), CurveError> {
    risk.validate()?;
    check_market_max(curve, risk)?;
    for zone in zones(curve).as_slice() {
        if !zone_safe(
            curve.side,
            zone,
            zone.multiplier,
            curve.band_bps,
            curve.safety_margin_bps,
            risk,
        )? {
            return Err(CurveError::UnsafeZone(violation(curve, zone, risk)?));
        }
    }
    Ok(())
}

/// Like [`validate_safety`] but reports every unsafe zone. Intended for
/// off-chain use (UI hints); the program uses [`validate_safety`].
#[cfg(feature = "alloc")]
pub fn collect_violations(
    curve: &Curve,
    risk: &MarketRisk,
) -> Result<alloc::vec::Vec<ZoneViolation>, CurveError> {
    risk.validate()?;
    let mut out = alloc::vec::Vec::new();
    for zone in zones(curve).as_slice() {
        if !zone_safe(
            curve.side,
            zone,
            zone.multiplier,
            curve.band_bps,
            curve.safety_margin_bps,
            risk,
        )? {
            out.push(violation(curve, zone, risk)?);
        }
    }
    Ok(out)
}

fn check_market_max(curve: &Curve, risk: &MarketRisk) -> Result<(), CurveError> {
    use crate::curve::MultiplierRole;
    let max = risk.max_multiplier;
    if curve.start_multiplier > max {
        return Err(CurveError::MultiplierAboveMarketMax {
            role: MultiplierRole::Start,
            max,
        });
    }
    let params = curve.to_params();
    for (index, checkpoint) in params.checkpoints().iter().enumerate() {
        if checkpoint.multiplier > max {
            return Err(CurveError::MultiplierAboveMarketMax {
                role: MultiplierRole::Checkpoint { index: index as u8 },
                max,
            });
        }
    }
    if let Some(pullback) = curve.pullback
        && pullback.multiplier > max
    {
        return Err(CurveError::MultiplierAboveMarketMax {
            role: MultiplierRole::Pullback,
            max,
        });
    }
    Ok(())
}
