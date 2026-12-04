//! Global configuration, PDA `[b"config"]`.
//!
//! The admin (deployer) key can change the Flight builder fee (bounded by
//! [`MAX_FLIGHT_FEE_BPS`]), the price staleness threshold and whether new
//! policies may be opened. No instruction lets the admin touch a policy, its
//! Phoenix account or its tip vault.

use bytemuck::{Pod, Zeroable};

use crate::venue::{FlightRoute, FlightSettings};

/// Highest builder fee the admin can configure (0.10%).
pub const MAX_FLIGHT_FEE_BPS: u16 = 10;
/// Default maximum mark price age in slots (about 10 seconds).
pub const DEFAULT_MAX_PRICE_AGE_SLOTS: u64 = 25;
/// Bounds for the staleness threshold.
/// Phoenix's own oracle staleness window: a stricter limit would let the
/// admin make every price Phoenix considers fresh too old to rebalance on
/// (REVIEW.md M-1).
pub const MIN_MAX_PRICE_AGE_SLOTS: u64 = 25;
/// At most 150 slots (about a minute): a mark older than that no longer says
/// much about where the market is, and every step is taken on it (D-061).
pub const MAX_MAX_PRICE_AGE_SLOTS: u64 = 150;
pub const CONFIG_VERSION: u8 = 1;

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct Config {
    pub discriminator: [u8; 8],
    pub admin: [u8; 32],
    /// Flight builder authority whose trader account collects builder fees.
    pub flight_builder_authority: [u8; 32],
    /// Flight builder's Phoenix trader account.
    pub flight_builder_trader_account: [u8; 32],
    pub reserved_keys: [u8; 64],
    pub max_price_age_slots: u64,
    pub flight_fee_bps: u16,
    pub version: u8,
    pub bump: u8,
    pub new_policies_paused: u8,
    pub flight_enabled: u8,
    /// Bump of the `[b"__event_authority"]` PDA used for event self-CPIs.
    pub event_authority_bump: u8,
    pub _padding: [u8; 1],
    pub reserved: [u8; 64],
}

const _: () = assert!(core::mem::size_of::<Config>() == 248);

impl Config {
    pub const LEN: usize = core::mem::size_of::<Config>();

    pub fn flight_enabled(&self) -> bool {
        self.flight_enabled != 0
    }

    pub fn new_policies_paused(&self) -> bool {
        self.new_policies_paused != 0
    }

    /// Flight routing for an instruction; `required` is false only where the
    /// owner must never be blocked by Flight (closing).
    pub fn flight_route(&self, required: bool) -> FlightRoute {
        if !self.flight_enabled() {
            return FlightRoute::Off;
        }
        let settings = FlightSettings {
            builder_authority: self.flight_builder_authority,
            builder_trader_account: self.flight_builder_trader_account,
            fee_bps: self.flight_fee_bps.min(MAX_FLIGHT_FEE_BPS),
        };
        if required {
            FlightRoute::Required(settings)
        } else {
            FlightRoute::Optional(settings)
        }
    }
}
