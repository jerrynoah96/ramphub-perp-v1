//! Instruction parameters, Borsh-encoded after the 8-byte discriminator.

use borsh::{BorshDeserialize, BorshSerialize};
use curve_math::curve::{Checkpoint, CurveParams, PullbackConfig, PullbackTrigger};
use curve_math::types::{MAX_CHECKPOINTS, Side};
use pinocchio::program_error::ProgramError;

use crate::error::{RamphubError, curve_error};
use crate::venue::VenueParams;

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct InitializeConfigParams {
    pub max_price_age_slots: u64,
    pub flight_fee_bps: u16,
    pub flight_enabled: bool,
    pub flight_builder_authority: [u8; 32],
    pub flight_builder_trader_account: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct UpdateConfigParams {
    pub max_price_age_slots: u64,
    pub flight_fee_bps: u16,
    pub flight_enabled: bool,
    pub flight_builder_authority: [u8; 32],
    pub flight_builder_trader_account: [u8; 32],
    pub new_policies_paused: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct CheckpointParam {
    pub price: u64,
    pub multiplier: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct PullbackParam {
    /// `0` = basis points of the peak, `1` = absolute price distance.
    pub trigger_kind: u8,
    pub trigger_value: u64,
    pub multiplier: u32,
}

/// Curve settings chosen by the owner. Prices are Phoenix ticks.
#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct CurveSettings {
    /// `0` = long, `1` = short.
    pub side: u8,
    pub start_multiplier: u32,
    pub stop_price: u64,
    /// `0` = no take-profit.
    pub take_profit_price: u64,
    pub checkpoints: Vec<CheckpointParam>,
    pub recovery_buffer_bps: u16,
    /// Must be 0: leverage changes only at the owner's marks (D-051).
    pub band_bps: u16,
    pub safety_margin_bps: u16,
    pub pullback: Option<PullbackParam>,
}

impl CurveSettings {
    /// Curve params anchored at `entry_price` (the mark price at creation).
    pub fn to_params(&self, entry_price: u64) -> Result<CurveParams, ProgramError> {
        let side = Side::from_u8(self.side).ok_or(RamphubError::InvalidSide)?;
        if self.checkpoints.len() > MAX_CHECKPOINTS {
            return Err(curve_error(curve_math::CurveError::TooManyCheckpoints));
        }
        let mut checkpoints = [Checkpoint::default(); MAX_CHECKPOINTS];
        for (slot, checkpoint) in checkpoints.iter_mut().zip(&self.checkpoints) {
            *slot = Checkpoint {
                price: checkpoint.price,
                multiplier: checkpoint.multiplier,
            };
        }
        let pullback = match self.pullback {
            Some(p) => Some(PullbackConfig {
                trigger: PullbackTrigger::from_parts(p.trigger_kind, p.trigger_value)
                    .ok_or_else(|| curve_error(curve_math::CurveError::InvalidPullbackTrigger))?,
                multiplier: p.multiplier,
            }),
            None => None,
        };
        Ok(CurveParams {
            side,
            entry_price,
            start_multiplier: self.start_multiplier,
            stop_price: self.stop_price,
            take_profit_price: self.take_profit_price,
            checkpoints,
            checkpoint_count: self.checkpoints.len() as u8,
            recovery_buffer_bps: self.recovery_buffer_bps,
            band_bps: self.band_bps,
            safety_margin_bps: self.safety_margin_bps,
            pullback,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct CreatePolicyParams {
    pub policy_id: u64,
    /// USDC atoms moved from the owner into the policy's Phoenix account.
    pub collateral: u64,
    pub curve: CurveSettings,
    /// Worst acceptable fill distance from the mark price, in bps.
    pub max_slippage_bps: u16,
    /// Lamports paid to a permissionless caller per resize.
    pub tip_lamports: u64,
    /// Lamports moved into the tip vault at creation (`0` or at least the
    /// rent-exempt minimum).
    pub tip_deposit: u64,
    /// The mark price must be within `[min_entry_price, max_entry_price]`;
    /// protects the owner against the market moving before the transaction
    /// lands.
    pub min_entry_price: u64,
    pub max_entry_price: u64,
    pub venue: VenueParams,
    /// Subaccount index (1 to 100) of the isolated child trader. Chosen at
    /// random by the client so the child's address is not known before the
    /// transaction lands (REVIEW.md H-2). Ignored by the simulated venue.
    pub child_subaccount: u8,
    /// `0`: open now at the market. Otherwise a limit entry: the curve is
    /// anchored at this price (ticks), which must be below the mark for a long
    /// and above it for a short, and the trade opens once the mark reaches it,
    /// filling no worse than it (D-052).
    pub limit_price: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct RebalanceParams {
    pub venue: VenueParams,
    /// Record the peak, arming, latch and pullback state at the mark without
    /// trading, for when Phoenix refuses the resize (REVIEW.md L-4). The
    /// multiplier on record is left as it is, so the resize stays due.
    pub record_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct UpdateCurveParams {
    pub curve: CurveSettings,
    pub max_slippage_bps: u16,
    pub tip_lamports: u64,
    pub venue: VenueParams,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct ClosePolicyParams {
    /// Worst acceptable fill distance from the mark price for the closing
    /// order, in bps.
    pub max_slippage_bps: u16,
    pub venue: VenueParams,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct PartialCloseParams {
    /// Share of the position to sell and of the money to withdraw, in bps
    /// (1 to 9,999; all of it is `close_policy`).
    pub share_bps: u16,
    /// Worst acceptable fill distance from the mark price, in bps.
    pub max_slippage_bps: u16,
    pub venue: VenueParams,
}

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct TopUpTipsParams {
    pub amount: u64,
}

pub fn parse<T: BorshDeserialize>(data: &[u8]) -> Result<T, ProgramError> {
    T::try_from_slice(data).map_err(|_| RamphubError::InvalidInstruction.into())
}
