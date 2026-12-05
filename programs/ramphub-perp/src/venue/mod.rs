//! Execution venue.
//!
//! Every instruction talks to the exchange through [`Venue`]. The default
//! build uses Phoenix Perps through CPI ([`phoenix`]); the `stub-venue` build
//! swaps in a small simulated exchange that lives inside this program
//! ([`stub`]) so the whole instruction set can be tested without the Phoenix
//! protocol binaries. Both expose the same methods with the same semantics:
//!
//! * prices are ticks, sizes base lots, money quote lots;
//! * orders are immediate-or-cancel with a limit price (the slippage bound);
//! * the floor is a native stop-loss (plus optional take-profit) that closes
//!   the position without any Ramphub Perp crank.

use curve_math::types::Side;
use pinocchio::pubkey::Pubkey;

#[cfg(not(feature = "stub-venue"))]
pub mod phoenix;
#[cfg(not(feature = "stub-venue"))]
pub mod phoenix_conditional;
#[cfg(not(feature = "stub-venue"))]
pub mod phoenix_flight;
#[cfg(not(feature = "stub-venue"))]
pub mod phoenix_layout;
pub mod phoenix_preferences;
#[cfg(feature = "stub-venue")]
pub mod stub;

#[cfg(not(feature = "stub-venue"))]
pub use phoenix::{Venue, VenueParams};
#[cfg(feature = "stub-venue")]
pub use stub::{Venue, VenueParams};

/// Which accounts an instruction supplies in its venue tail.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VenueMode {
    /// Market data and the policy's trader accounts (rebalance, update).
    Trading,
    /// Trading plus the accounts needed to move collateral (create, close).
    Funding,
}

/// The Flight builder that collects the protocol fee (from the config).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FlightSettings {
    pub builder_authority: Pubkey,
    pub builder_trader_account: Pubkey,
    /// Builder fee charged on every order routed through Flight.
    pub fee_bps: u16,
}

/// Whether an instruction routes its market orders through Flight.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlightRoute {
    /// Flight is disabled in the config: the tail must not carry it.
    Off,
    /// Flight is enabled and this instruction must use it.
    Required(FlightSettings),
    /// Flight is enabled but optional (closing is never blocked by it).
    Optional(FlightSettings),
}

/// Mark price and market parameters.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarketSnapshot {
    /// Mark price in ticks.
    pub mark_price: u64,
    /// Slot the mark price was last set.
    pub price_slot: u64,
    /// Quote lots per base lot per tick.
    pub tick_size: u64,
    pub base_lot_decimals: i8,
    /// Market maximum leverage in hundredths.
    pub max_multiplier: u32,
    /// Maintenance margin as a share of initial margin (bps).
    pub maintenance_factor_bps: u16,
    pub asset_id: u32,
    /// Largest position (base lots) at `max_multiplier`: Phoenix's first
    /// leverage tier. Larger positions fall in tiers with lower leverage,
    /// which the curve is not validated for (REVIEW.md L-7). `0` = no limit.
    pub max_position_lots: u64,
    /// The latest outside spot prices behind Phoenix's mark, one per source
    /// as `(slot, ticks)`; `(0, 0)` where a source is unused. The simulated
    /// venue reports its mark as the only source.
    pub spot_prices: [(u64, u64); SPOT_PRICE_SOURCES],
}

/// Phoenix keeps the latest spot price of up to five outside exchanges.
pub const SPOT_PRICE_SOURCES: usize = 5;

impl MarketSnapshot {
    /// Quote lots for one base lot at the mark price.
    pub fn price_per_lot(&self) -> u128 {
        self.mark_price as u128 * self.tick_size as u128
    }
}

/// The policy's position as seen by the venue.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PositionSnapshot {
    /// Signed size in base lots (positive long, negative short).
    pub base_lots: i64,
    /// Collateral plus unrealized PnL plus unsettled funding, in quote lots.
    pub equity: i128,
}

/// An immediate-or-cancel order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OrderRequest {
    pub buy: bool,
    pub base_lots: u64,
    /// Worst acceptable price in ticks.
    pub limit_price: u64,
    pub reduce_only: bool,
}

/// What actually traded.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Fill {
    pub base_lots: u64,
}

/// Execution bound of the native stop, in bps past its trigger. Phoenix
/// executes a triggered stop as an immediate-or-cancel order that must fill
/// in full within this bound, so a gap past a tight bound would leave the
/// position open. The floor's job is to get out, so its bound is wide; the
/// take-profit keeps the policy's normal slippage bound (DECISIONS.md D-028).
pub const FLOOR_SLIPPAGE_BPS: u16 = 5_000;

/// Native stop-loss and take-profit covering the whole position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FloorRequest {
    pub side: Side,
    pub stop_price: u64,
    /// `0` = no take-profit.
    pub take_profit_price: u64,
    /// Current absolute position size in base lots.
    pub position_base_lots: u64,
    /// Execution price bound for the take-profit, in bps from its trigger.
    pub max_slippage_bps: u16,
    /// Worst execution price for the stop: the tighter of
    /// [`FLOOR_SLIPPAGE_BPS`] past it and where the position would be
    /// liquidated anyway (curve-math `stop_execution_bound`, REVIEW.md M-4).
    pub stop_execution_price: u64,
}

impl FloorRequest {
    /// The floor for `curve` on a position of `position_base_lots`.
    pub fn new(
        curve: &curve_math::Curve,
        risk: &curve_math::MarketRisk,
        position_base_lots: u64,
        max_slippage_bps: u16,
    ) -> Result<Self, pinocchio::program_error::ProgramError> {
        Ok(Self {
            side: curve.side,
            stop_price: curve.stop_price,
            take_profit_price: curve.take_profit_price,
            position_base_lots,
            max_slippage_bps,
            stop_execution_price: curve_math::safety::stop_execution_bound(
                curve,
                risk,
                FLOOR_SLIPPAGE_BPS,
            )
            .map_err(crate::error::curve_error)?,
        })
    }
}

/// Result of moving the free collateral to the owner.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Withdrawal {
    /// Quote lots (USDC atoms) that reached the owner's account.
    pub forwarded: u64,
    /// Collateral the exchange still holds back (a deposit cooldown); a
    /// later close collects it.
    pub pending: bool,
}

/// Venue accounts recorded in the policy at creation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TraderKeys {
    pub market: Pubkey,
    pub parent_trader: Pubkey,
    pub child_trader: Pubkey,
}
