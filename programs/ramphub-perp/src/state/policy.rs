//! Policy account, PDA `[b"policy", owner, policy_id.to_le_bytes()]`.
//!
//! One policy is one protected trade: its curve, its persisted curve state and
//! references to the Phoenix accounts the policy's authority PDA controls.
//! Prices are Phoenix ticks, money is quote lots (USDC atoms) and multipliers
//! are hundredths of leverage.

use bytemuck::{Pod, Zeroable};
use curve_math::curve::{Checkpoint, Curve, CurveParams, PullbackConfig, PullbackTrigger};
use curve_math::eval::CurveState;
use curve_math::types::{MAX_CHECKPOINTS, Side};
use curve_math::{CurveError, MarketRisk};

pub const POLICY_VERSION: u8 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PolicyStatus {
    /// Position is open and managed by the curve.
    Active = 0,
    /// The native stop or take-profit closed the position; the owner can
    /// withdraw with `close_policy`.
    Closing = 1,
    /// Collateral returned to the owner.
    Closed = 2,
    /// A limit entry: collateral deposited, waiting for the mark to reach the
    /// limit price (the policy's entry price); anyone may then open it with
    /// `rebalance` (D-052). The owner can cancel with `close_policy`.
    Pending = 3,
}

impl PolicyStatus {
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Active),
            1 => Some(Self::Closing),
            2 => Some(Self::Closed),
            3 => Some(Self::Pending),
            _ => None,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, Pod, Zeroable, PartialEq, Eq)]
pub struct CheckpointRecord {
    pub price: u64,
    pub multiplier: u32,
    pub _padding: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct Policy {
    pub discriminator: [u8; 8],
    pub owner: [u8; 32],
    /// Venue market account (Phoenix orderbook).
    pub market: [u8; 32],
    /// Phoenix cross-margin parent trader of the authority PDA.
    pub parent_trader: [u8; 32],
    /// Phoenix isolated child trader holding the position.
    pub child_trader: [u8; 32],
    pub policy_id: u64,
    pub entry_price: u64,
    pub stop_price: u64,
    /// `0` when no take-profit is set.
    pub take_profit_price: u64,
    pub pullback_trigger_value: u64,
    pub peak_price: u64,
    /// Lamports paid to a permissionless caller for each resize.
    pub tip_lamports: u64,
    pub step_counter: u64,
    pub last_resize_slot: u64,
    pub last_update_slot: u64,
    pub created_at: i64,
    /// Collateral deposited at open, in quote lots.
    pub collateral_deposited: u64,
    /// Signed position size after the last update, in base lots.
    pub position_base_lots: i64,
    /// Equity at the last update, in quote lots.
    pub last_equity: i64,
    pub last_price: u64,
    /// Quote lots per base lot per tick, captured at creation.
    pub tick_size: u64,
    pub checkpoints: [CheckpointRecord; MAX_CHECKPOINTS],
    pub start_multiplier: u32,
    pub effective_multiplier: u32,
    pub pullback_multiplier: u32,
    pub asset_id: u32,
    /// Market maximum leverage captured at creation (hundredths).
    pub max_multiplier: u32,
    pub recovery_buffer_bps: u16,
    pub band_bps: u16,
    pub safety_margin_bps: u16,
    pub max_slippage_bps: u16,
    pub maintenance_factor_bps: u16,
    pub version: u8,
    pub bump: u8,
    pub authority_bump: u8,
    pub tip_vault_bump: u8,
    pub status: u8,
    pub side: u8,
    pub checkpoint_count: u8,
    pub latched_level: u8,
    pub armed: u8,
    pub pullback_active: u8,
    pub pullback_enabled: u8,
    pub pullback_trigger_kind: u8,
    pub base_lot_decimals: i8,
    /// Up checkpoints currently applied (curve-math `CurveState::up_level`).
    pub up_level: u8,
    /// Highest up level applied since entry or the last curve edit
    /// (`CurveState::up_max`, REVIEW.md M-2).
    pub up_max: u8,
    pub _padding: [u8; 3],
    pub reserved: [u8; 128],
}

const _: () = assert!(core::mem::size_of::<Policy>() == 696);

impl Policy {
    pub const LEN: usize = core::mem::size_of::<Policy>();

    pub fn status(&self) -> Option<PolicyStatus> {
        PolicyStatus::from_u8(self.status)
    }

    pub fn side(&self) -> Option<Side> {
        Side::from_u8(self.side)
    }

    /// Rebuild the curve from stored fields.
    pub fn curve(&self) -> Result<Curve, CurveError> {
        Curve::new(&self.curve_params()?)
    }

    pub fn curve_params(&self) -> Result<CurveParams, CurveError> {
        let side = self.side().ok_or(CurveError::StopOnWrongSide)?;
        let count = usize::from(self.checkpoint_count).min(MAX_CHECKPOINTS);
        let mut checkpoints = [Checkpoint::default(); MAX_CHECKPOINTS];
        for (slot, record) in checkpoints.iter_mut().zip(&self.checkpoints[..count]) {
            *slot = Checkpoint {
                price: record.price,
                multiplier: record.multiplier,
            };
        }
        let pullback = if self.pullback_enabled != 0 {
            Some(PullbackConfig {
                trigger: PullbackTrigger::from_parts(
                    self.pullback_trigger_kind,
                    self.pullback_trigger_value,
                )
                .ok_or(CurveError::InvalidPullbackTrigger)?,
                multiplier: self.pullback_multiplier,
            })
        } else {
            None
        };
        Ok(CurveParams {
            side,
            entry_price: self.entry_price,
            start_multiplier: self.start_multiplier,
            stop_price: self.stop_price,
            take_profit_price: self.take_profit_price,
            checkpoints,
            checkpoint_count: count as u8,
            recovery_buffer_bps: self.recovery_buffer_bps,
            band_bps: self.band_bps,
            safety_margin_bps: self.safety_margin_bps,
            pullback,
        })
    }

    /// Store a validated curve (checkpoints adverse-first then favourable).
    pub fn set_curve(&mut self, curve: &Curve) {
        let params = curve.to_params();
        self.side = curve.side as u8;
        self.entry_price = curve.entry_price;
        self.start_multiplier = curve.start_multiplier;
        self.stop_price = curve.stop_price;
        self.take_profit_price = curve.take_profit_price;
        self.checkpoints = [CheckpointRecord::default(); MAX_CHECKPOINTS];
        for (record, checkpoint) in self.checkpoints.iter_mut().zip(params.checkpoints()) {
            *record = CheckpointRecord {
                price: checkpoint.price,
                multiplier: checkpoint.multiplier,
                _padding: 0,
            };
        }
        self.checkpoint_count = params.checkpoint_count;
        self.recovery_buffer_bps = curve.recovery_buffer_bps;
        self.band_bps = curve.band_bps;
        self.safety_margin_bps = curve.safety_margin_bps;
        match curve.pullback {
            Some(pullback) => {
                self.pullback_enabled = 1;
                self.pullback_trigger_kind = pullback.trigger.kind();
                self.pullback_trigger_value = pullback.trigger.value();
                self.pullback_multiplier = pullback.multiplier;
            }
            None => {
                self.pullback_enabled = 0;
                self.pullback_trigger_kind = 0;
                self.pullback_trigger_value = 0;
                self.pullback_multiplier = 0;
            }
        }
    }

    pub fn curve_state(&self) -> CurveState {
        CurveState {
            latched_level: self.latched_level,
            armed: self.armed != 0,
            pullback_active: self.pullback_active != 0,
            peak_price: self.peak_price,
            effective_multiplier: self.effective_multiplier,
            up_level: self.up_level,
            up_max: self.up_max,
        }
    }

    pub fn set_curve_state(&mut self, state: &CurveState) {
        self.latched_level = state.latched_level;
        self.armed = u8::from(state.armed);
        self.pullback_active = u8::from(state.pullback_active);
        self.peak_price = state.peak_price;
        self.effective_multiplier = state.effective_multiplier;
        self.up_level = state.up_level;
        self.up_max = state.up_max;
    }

    pub fn market_risk(&self) -> MarketRisk {
        MarketRisk {
            max_multiplier: self.max_multiplier,
            maintenance_factor_bps: self.maintenance_factor_bps,
        }
    }
}
