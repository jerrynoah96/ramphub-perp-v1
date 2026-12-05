//! Phoenix Perps venue (CPI through `phoenix-rise`).
//!
//! Each policy trades through its own authority PDA `[b"authority", policy]`
//! (DECISIONS.md D-006):
//!
//! * the authority's Phoenix cross-margin parent trader
//!   (`trader_pda_index = 0`, `subaccount_index = 0`) must already be
//!   registered and onboarded (D-007);
//! * the position lives in the isolated child trader (`subaccount_index = 1`,
//!   `max_positions = 1`, permissionless collateral sweeps disabled), created
//!   and synced from the parent by `create_policy`;
//! * collateral goes owner USDC -> authority USDC ATA -> Ember -> authority
//!   Phoenix-token ATA -> Phoenix deposit into the child, and back the same way
//!   on close, always ending in the policy owner's own USDC account;
//! * the floor and take-profit are one Phoenix position conditional order
//!   sized at 100% of the position (D-016);
//! * prices come from the `PerpAssetMap` mark price, equity from Hawkeye
//!   `ViewMargin` and the position from the child trader account (D-008,
//!   D-009).
//!
//! Every account the program reads is checked against a hard-coded program
//! id, the Phoenix global configuration, the Ember state, or the keys stored
//! in the policy. Accounts that are only forwarded to Phoenix (orderbook,
//! spline collection, arena accounts) are validated by Phoenix itself.

use borsh::{BorshDeserialize, BorshSerialize};
use curve_math::types::Side;
use phoenix_rise::accounts::conditional_orders::ConditionalOrders;
use phoenix_rise::accounts::trader::{Trader, TraderHeader};
use phoenix_rise::ix::conditional_order::TriggerOrderParams;
use phoenix_rise::ix::cpi::{CpiScratch, ember, hawkeye, phoenix as px};
use phoenix_rise::ix::types::{
    Direction, OrderFlags, SelfTradeBehavior, Side as PhoenixSide, StopLossOrderKind,
};
use pinocchio::ProgramResult;
use pinocchio::account_info::AccountInfo;
use pinocchio::cpi::{invoke, slice_invoke_signed};
use pinocchio::instruction::{AccountMeta, Instruction, Seed, Signer};
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::{Pubkey, find_program_address};
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;

use super::phoenix_conditional::{
    POSITION_CONDITIONAL_ACCOUNTS, POSITION_CONDITIONAL_MAX_LEN, encode_position_conditional,
};
use super::phoenix_flight::{
    FLIGHT_GLOBAL_STATE, FLIGHT_PROGRAM_ID, FLIGHT_TRADER_ONBOARDING_AUTHORITY,
    MARKET_ORDER_MAX_LEN, ONBOARD_TRADER_ACCOUNTS, PROXY_ACCOUNTS, PROXY_PREFIX_LEN,
    encode_market_order, encode_onboard_trader, encode_proxy_prefix,
};
use super::phoenix_layout::{self, GlobalKeys};
use super::{
    Fill, FlightRoute, FloorRequest, MarketSnapshot, OrderRequest, PositionSnapshot, TraderKeys,
    VenueMode, Withdrawal,
};
use crate::checks::token_account;
use crate::error::RamphubError;
use crate::math::slippage_limit;
use crate::pda::ONBOARDER_SEED;

/// Phoenix Eternal (mainnet).
#[cfg(not(feature = "phoenix-beta"))]
pub const PHOENIX_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
#[cfg(not(feature = "phoenix-beta"))]
pub const PHOENIX_LOG_AUTHORITY: Pubkey =
    pinocchio_pubkey::pubkey!("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
#[cfg(not(feature = "phoenix-beta"))]
pub const PHOENIX_GLOBAL_CONFIG: Pubkey =
    pinocchio_pubkey::pubkey!("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
/// Phoenix's beta deployment on mainnet (Rise `BETA_*` constants, D-041).
#[cfg(feature = "phoenix-beta")]
pub const PHOENIX_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("phDEVv4w6BcfkLrLNeXr8HhhgQxnxziVGXpGPcaadMf");
#[cfg(feature = "phoenix-beta")]
pub const PHOENIX_LOG_AUTHORITY: Pubkey =
    pinocchio_pubkey::pubkey!("8Q1zeC7qAPUhJ2ncHAW8N1TGcpMVDsSxdSBPLaE8G2ab");
#[cfg(feature = "phoenix-beta")]
pub const PHOENIX_GLOBAL_CONFIG: Pubkey =
    pinocchio_pubkey::pubkey!("3CkM38UaZW6nyTJku4ABE5jjS5AComQErrkd55LGTfxa");
/// Hawkeye and Ember serve both deployments.
pub const HAWKEYE_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
pub const EMBER_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
/// Ember state PDA `[phoenix_program, b"state"]` under Ember.
#[cfg(not(feature = "phoenix-beta"))]
pub const EMBER_STATE: Pubkey =
    pinocchio_pubkey::pubkey!("6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz");
#[cfg(feature = "phoenix-beta")]
pub const EMBER_STATE: Pubkey =
    pinocchio_pubkey::pubkey!("HVpfk2HMkR85rvaXezoNjXfB5J4ds4PurSfi6n4DPm2Z");
/// Ember vault PDA `[phoenix_program, b"vault"]` under Ember.
#[cfg(not(feature = "phoenix-beta"))]
pub const EMBER_VAULT: Pubkey =
    pinocchio_pubkey::pubkey!("FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq");
#[cfg(feature = "phoenix-beta")]
pub const EMBER_VAULT: Pubkey =
    pinocchio_pubkey::pubkey!("GtoESoG71roKfMD4SKADGcCV5s2KHNLq5RER7tMDfD8T");
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

pub const TRADER_SEED: &[u8] = b"trader";
pub const CONDITIONAL_ORDERS_SEED: &[u8] = b"conditional_orders";
pub const PARENT_SUBACCOUNT_INDEX: u8 = 0;
/// The child's subaccount index used by tests and clients before
/// `create_policy` took it as a parameter; any of 1 to
/// [`MAX_CHILD_SUBACCOUNT`] works.
pub const CHILD_SUBACCOUNT_INDEX: u8 = 1;
/// Highest child subaccount index: Rise's `register_trader` encoder refuses
/// indexes above 100 (Phoenix itself accepted up to 255 on the fixture).
pub const MAX_CHILD_SUBACCOUNT: u8 = 100;
/// Order slots in the child's conditional-orders account (Rise default).
pub const CONDITIONAL_ORDERS_CAPACITY: u8 = 8;
/// Scratch size for Phoenix CPIs: 13 fixed accounts plus the arenas.
const MAX_CPI_ACCOUNTS: usize = 32;
/// `CreateIdempotent` in the SPL associated token account program.
const ATA_CREATE_IDEMPOTENT: u8 = 1;

/// Trading-mode tail length before the arena accounts.
pub const TRADING_ACCOUNTS: usize = 11;
/// Funding-mode tail length before the arena accounts.
pub const FUNDING_ACCOUNTS: usize = 21;

/// Flight builder accounts in the tail when orders are routed through Flight.
pub const FLIGHT_ACCOUNTS: usize = 5;
/// Onboarding accounts for [`ONBOARD_DELEGATED`].
pub const DELEGATED_ONBOARDING_ACCOUNTS: usize = 2;
/// Onboarding accounts for [`ONBOARD_FLIGHT`].
pub const FLIGHT_ONBOARDING_ACCOUNTS: usize = 4;

/// The parent trader must already be onboarded.
pub const ONBOARD_NONE: u8 = 0;
/// Register the parent and enable it with `SetTraderCapabilitiesDelegated`,
/// signed by the program's onboarder PDA holding Phoenix's trader-onboarding
/// permission (DECISIONS.md D-007, option 3).
pub const ONBOARD_DELEGATED: u8 = 1;
/// Create and onboard the parent through Flight `onboard_trader`, signed by
/// the onboarder PDA set as the builder's onboarder signer (D-007, option 1).
pub const ONBOARD_FLIGHT: u8 = 2;
/// `max_positions` of a parent the program registers (the smallest cross
/// margin size the Phoenix API accepts).
pub const PARENT_MAX_POSITIONS: u32 = 32;

/// Venue-specific instruction parameters.
#[derive(Clone, Debug, Default, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct VenueParams {
    /// Number of Phoenix global trader index accounts in the tail.
    pub global_trader_index_count: u8,
    /// Number of Phoenix active trader buffer accounts in the tail.
    pub active_trader_buffer_count: u8,
    /// The tail carries the Flight builder accounts and market orders are
    /// routed through Flight with the configured builder fee.
    pub flight: bool,
    /// How `create_policy` onboards a missing parent trader
    /// (`ONBOARD_NONE`, `ONBOARD_DELEGATED` or `ONBOARD_FLIGHT`).
    pub onboarding: u8,
}

/// Flight builder accounts.
struct Flight<'a> {
    program: &'a AccountInfo,
    global_state: &'a AccountInfo,
    builder_authority: &'a AccountInfo,
    builder_trader_account: &'a AccountInfo,
    builder_state: &'a AccountInfo,
    fee_bps: u16,
}

/// Accounts used to onboard a new parent trader.
enum Onboarding<'a> {
    None,
    Delegated {
        onboarder: &'a AccountInfo,
        permission: &'a AccountInfo,
    },
    Flight {
        onboarder: &'a AccountInfo,
        onboarding_authority: &'a AccountInfo,
        risk_permission: &'a AccountInfo,
        market_permission: &'a AccountInfo,
    },
}

/// Collateral-movement accounts (funding mode only).
struct Funding<'a> {
    ember_program: &'a AccountInfo,
    ember_state: &'a AccountInfo,
    ember_vault: &'a AccountInfo,
    usdc_mint: &'a AccountInfo,
    canonical_mint: &'a AccountInfo,
    authority_usdc: &'a AccountInfo,
    authority_phoenix: &'a AccountInfo,
    global_vault: &'a AccountInfo,
    withdraw_queue: &'a AccountInfo,
    associated_token_program: &'a AccountInfo,
}

/// Venue tail:
///
/// Trading mode (`rebalance`, `update_curve`):
///
/// 0. phoenix_program
/// 1. hawkeye_program
/// 2. phoenix_log_authority
/// 3. phoenix_global_config (w)
/// 4. perp_asset_map (w)
/// 5. orderbook (w)
/// 6. spline_collection (w)
/// 7. parent_trader (w)
/// 8. child_trader (w)
/// 9. conditional_orders (w): `[b"conditional_orders", child_trader]`
/// 10. system_program
///
/// Funding mode (`create_policy`, `close_policy`) continues with:
///
/// 11. ember_program
/// 12. ember_state
/// 13. ember_vault (w)
/// 14. usdc_mint
/// 15. canonical_mint (w)
/// 16. authority_usdc (w): the authority's USDC ATA
/// 17. authority_phoenix (w): the authority's Phoenix-token ATA
/// 18. global_vault (w)
/// 19. withdraw_queue (w)
/// 20. associated_token_program
///
/// With `VenueParams::flight`, the Flight accounts follow:
///
/// * flight_program
/// * flight_global_state
/// * builder_authority (must match the config)
/// * builder_trader_account (w) (must match the config)
/// * builder_state (w)
///
/// `create_policy` may then add onboarding accounts:
///
/// * `ONBOARD_DELEGATED`: onboarder PDA `[b"onboarder"]`, its Phoenix
///   permission account (w)
/// * `ONBOARD_FLIGHT` (needs the Flight accounts): onboarder PDA, Flight
///   trader-onboarding authority, risk-authority permission (w),
///   market-authority permission (w)
///
/// and every tail ends with `global_trader_index_count` global trader index
/// accounts (w) and `active_trader_buffer_count` active trader buffer
/// accounts (w).
pub struct Venue<'a> {
    phoenix_program: &'a AccountInfo,
    hawkeye_program: &'a AccountInfo,
    log_authority: &'a AccountInfo,
    global_config: &'a AccountInfo,
    perp_asset_map: &'a AccountInfo,
    orderbook: &'a AccountInfo,
    spline_collection: &'a AccountInfo,
    parent_trader: &'a AccountInfo,
    child_trader: &'a AccountInfo,
    conditional_orders: &'a AccountInfo,
    system_program: &'a AccountInfo,
    funding: Option<Funding<'a>>,
    flight: Option<Flight<'a>>,
    /// Flight is required for orders that add risk (REVIEW.md M-1): orders
    /// that only reduce it never depend on Flight or its builder.
    flight_required: bool,
    onboarding: Onboarding<'a>,
    global_trader_index: &'a [AccountInfo],
    active_trader_buffer: &'a [AccountInfo],
    /// Byte offset of this market's entry in the perp asset map.
    market_offset: usize,
    /// The market is an active perp in the perp asset map. Only closing may
    /// load a market Phoenix has closed, and every method reading the market
    /// refuses then (REVIEW.md M-3).
    market_active: bool,
    asset_id: u32,
}

fn invalid() -> ProgramError {
    RamphubError::InvalidVenueAccounts.into()
}

fn require(condition: bool) -> ProgramResult {
    if condition { Ok(()) } else { Err(invalid()) }
}

fn require_key(account: &AccountInfo, expected: &Pubkey) -> ProgramResult {
    require(account.key() == expected)
}

/// The program's onboarder signer PDA `[b"onboarder"]` and its bump.
fn onboarder_address() -> (Pubkey, u8) {
    find_program_address(&[ONBOARDER_SEED], &crate::ID)
}

fn trader_address(authority: &Pubkey, subaccount_index: u8) -> Pubkey {
    let schema = [PARENT_SUBACCOUNT_INDEX, subaccount_index];
    find_program_address(&[TRADER_SEED, authority, &schema], &PHOENIX_PROGRAM_ID).0
}

impl<'a> Venue<'a> {
    pub fn load(
        tail: &'a [AccountInfo],
        params: &VenueParams,
        mode: VenueMode,
        route: FlightRoute,
    ) -> Result<Self, ProgramError> {
        let fixed = match mode {
            VenueMode::Trading => TRADING_ACCOUNTS,
            VenueMode::Funding => FUNDING_ACCOUNTS,
        };
        let flight_required = matches!(route, FlightRoute::Required(_));
        let settings = match (route, params.flight) {
            (FlightRoute::Off, true) => return Err(invalid()),
            (FlightRoute::Required(settings) | FlightRoute::Optional(settings), true) => {
                Some(settings)
            }
            (_, false) => None,
        };
        let flight_count = if params.flight { FLIGHT_ACCOUNTS } else { 0 };
        let onboarding_count = match (params.onboarding, mode, params.flight) {
            (ONBOARD_NONE, _, _) => 0,
            (ONBOARD_DELEGATED, VenueMode::Funding, _) => DELEGATED_ONBOARDING_ACCOUNTS,
            (ONBOARD_FLIGHT, VenueMode::Funding, true) => FLIGHT_ONBOARDING_ACCOUNTS,
            _ => return Err(invalid()),
        };
        let gti_count = params.global_trader_index_count as usize;
        let atb_count = params.active_trader_buffer_count as usize;
        let before_arenas = fixed + flight_count + onboarding_count;
        if gti_count == 0 || atb_count == 0 || tail.len() != before_arenas + gti_count + atb_count {
            return Err(invalid());
        }
        let (accounts, arenas) = tail.split_at(before_arenas);
        let (global_trader_index, active_trader_buffer) = arenas.split_at(gti_count);
        let flight = settings.map(|settings| Flight {
            program: &accounts[fixed],
            global_state: &accounts[fixed + 1],
            builder_authority: &accounts[fixed + 2],
            builder_trader_account: &accounts[fixed + 3],
            builder_state: &accounts[fixed + 4],
            fee_bps: settings.fee_bps,
        });
        let first = fixed + flight_count;
        let onboarding = match params.onboarding {
            ONBOARD_DELEGATED => Onboarding::Delegated {
                onboarder: &accounts[first],
                permission: &accounts[first + 1],
            },
            ONBOARD_FLIGHT => Onboarding::Flight {
                onboarder: &accounts[first],
                onboarding_authority: &accounts[first + 1],
                risk_permission: &accounts[first + 2],
                market_permission: &accounts[first + 3],
            },
            _ => Onboarding::None,
        };
        if let (Some(flight), Some(settings)) = (&flight, &settings) {
            require_key(flight.program, &FLIGHT_PROGRAM_ID)?;
            require_key(flight.global_state, &FLIGHT_GLOBAL_STATE)?;
            require_key(flight.builder_authority, &settings.builder_authority)?;
            require_key(
                flight.builder_trader_account,
                &settings.builder_trader_account,
            )?;
            require(flight.builder_state.is_owned_by(&FLIGHT_PROGRAM_ID))?;
        }
        match &onboarding {
            Onboarding::None => {}
            Onboarding::Delegated { onboarder, .. } => {
                require_key(onboarder, &onboarder_address().0)?;
            }
            Onboarding::Flight {
                onboarder,
                onboarding_authority,
                ..
            } => {
                require_key(onboarder, &onboarder_address().0)?;
                require_key(onboarding_authority, &FLIGHT_TRADER_ONBOARDING_AUTHORITY)?;
            }
        }

        let funding = match mode {
            VenueMode::Trading => None,
            VenueMode::Funding => Some(Funding {
                ember_program: &accounts[11],
                ember_state: &accounts[12],
                ember_vault: &accounts[13],
                usdc_mint: &accounts[14],
                canonical_mint: &accounts[15],
                authority_usdc: &accounts[16],
                authority_phoenix: &accounts[17],
                global_vault: &accounts[18],
                withdraw_queue: &accounts[19],
                associated_token_program: &accounts[20],
            }),
        };
        let mut venue = Self {
            flight_required,
            phoenix_program: &accounts[0],
            hawkeye_program: &accounts[1],
            log_authority: &accounts[2],
            global_config: &accounts[3],
            perp_asset_map: &accounts[4],
            orderbook: &accounts[5],
            spline_collection: &accounts[6],
            parent_trader: &accounts[7],
            child_trader: &accounts[8],
            conditional_orders: &accounts[9],
            system_program: &accounts[10],
            funding,
            flight,
            onboarding,
            global_trader_index,
            active_trader_buffer,
            market_offset: 0,
            market_active: false,
            asset_id: 0,
        };
        venue.validate()?;
        Ok(venue)
    }

    fn validate(&mut self) -> ProgramResult {
        require_key(self.phoenix_program, &PHOENIX_PROGRAM_ID)?;
        require_key(self.hawkeye_program, &HAWKEYE_PROGRAM_ID)?;
        require_key(self.log_authority, &PHOENIX_LOG_AUTHORITY)?;
        require_key(self.global_config, &PHOENIX_GLOBAL_CONFIG)?;
        require_key(self.system_program, &pinocchio_system::ID)?;
        require(self.global_config.is_owned_by(&PHOENIX_PROGRAM_ID))?;
        let keys = self.global_keys()?;
        require_key(self.perp_asset_map, &keys.perp_asset_map)?;
        require_key(
            &self.global_trader_index[0],
            &keys.global_trader_index_header,
        )?;
        require_key(
            &self.active_trader_buffer[0],
            &keys.active_trader_buffer_header,
        )?;

        // The market: an active perp whose orderbook is the supplied account.
        // In funding mode (closing) a market Phoenix has closed is accepted:
        // Phoenix settles its positions before tombstoning it, and the
        // collateral must still be able to leave. Its orderbook may be gone,
        // so only its key is checked then, against the policy's market.
        require(self.perp_asset_map.is_owned_by(&PHOENIX_PROGRAM_ID))?;
        {
            let data = self.perp_asset_map.try_borrow_data()?;
            match phoenix_layout::find_market(&data, self.orderbook.key()) {
                Some(offset) => {
                    require(self.orderbook.is_owned_by(&PHOENIX_PROGRAM_ID))?;
                    self.market_offset = offset;
                    self.asset_id = phoenix_layout::read_market(&data, offset)
                        .ok_or_else(invalid)?
                        .asset_id;
                    self.market_active = true;
                }
                None if self.funding.is_some() => self.market_active = false,
                None => return Err(invalid()),
            }
        }

        if let Some(funding) = &self.funding {
            require_key(funding.ember_program, &EMBER_PROGRAM_ID)?;
            require_key(funding.ember_state, &EMBER_STATE)?;
            require_key(funding.ember_vault, &EMBER_VAULT)?;
            require_key(
                funding.associated_token_program,
                &ASSOCIATED_TOKEN_PROGRAM_ID,
            )?;
            require(funding.ember_state.is_owned_by(&EMBER_PROGRAM_ID))?;
            let mints = {
                let data = funding.ember_state.try_borrow_data()?;
                phoenix_layout::ember_mints(&data).ok_or_else(invalid)?
            };
            require(mints.phoenix_program == PHOENIX_PROGRAM_ID)?;
            require_key(funding.usdc_mint, &mints.input_mint)?;
            require_key(funding.canonical_mint, &mints.output_mint)?;
            require_key(funding.canonical_mint, &keys.canonical_mint)?;
            require_key(funding.global_vault, &keys.global_vault)?;
            require_key(funding.withdraw_queue, &keys.withdraw_queue)?;
        }
        Ok(())
    }

    fn global_keys(&self) -> Result<GlobalKeys, ProgramError> {
        let data = self.global_config.try_borrow_data()?;
        phoenix_layout::global_keys(&data).ok_or_else(invalid)
    }

    fn funding(&self) -> Result<&Funding<'a>, ProgramError> {
        self.funding.as_ref().ok_or_else(invalid)
    }

    /// Verify the tail matches what the policy recorded at creation.
    pub fn check_policy(&self, market: &Pubkey, parent: &Pubkey, child: &Pubkey) -> ProgramResult {
        require_key(self.orderbook, market)?;
        require_key(self.parent_trader, parent)?;
        require_key(self.child_trader, child)
    }

    pub fn market_key(&self) -> &Pubkey {
        self.orderbook.key()
    }

    /// The owner-facing collateral mint (USDC, Ember's input mint).
    pub fn collateral_mint(&self) -> Result<Pubkey, ProgramError> {
        Ok(*self.funding()?.usdc_mint.key())
    }

    /// Whether the market is an active perp (see `market_active`).
    pub fn market_active(&self) -> bool {
        self.market_active
    }

    fn require_market(&self) -> ProgramResult {
        if self.market_active {
            Ok(())
        } else {
            Err(RamphubError::InvalidVenueAccounts.into())
        }
    }

    pub fn market_snapshot(&self) -> Result<MarketSnapshot, ProgramError> {
        self.require_market()?;
        let data = self.perp_asset_map.try_borrow_data()?;
        let market = phoenix_layout::read_market(&data, self.market_offset).ok_or_else(invalid)?;
        let max_multiplier = market.tier0_max_leverage.saturating_mul(100);
        Ok(MarketSnapshot {
            mark_price: market.mark_price_ticks,
            price_slot: market.mark_price_slot,
            tick_size: market.tick_size,
            base_lot_decimals: market.base_lot_decimals,
            max_multiplier: max_multiplier.min(u32::MAX as u64) as u32,
            maintenance_factor_bps: market.maintenance_factor_bps,
            asset_id: market.asset_id,
            max_position_lots: market.tier0_upper_bound_lots,
            spot_prices: market.spot_prices,
        })
    }

    /// Signed child position in base lots.
    fn child_base_lots(&self) -> Result<i64, ProgramError> {
        self.require_market()?;
        self.settled_lots(self.asset_id)
    }

    /// The child holds no position in any asset.
    fn child_is_flat(&self) -> Result<bool, ProgramError> {
        require(self.child_trader.is_owned_by(&PHOENIX_PROGRAM_ID))?;
        let data = self.child_trader.try_borrow_data()?;
        let trader = Trader::try_from_account_bytes(&data).map_err(|_| invalid())?;
        let flat = trader
            .positions()
            .all(|(_, position)| position.base_lot_position().as_inner() == 0);
        Ok(flat)
    }

    /// Signed child position in `asset_id`, readable when the market is no
    /// longer active (closing on a closed market).
    pub fn settled_lots(&self, asset_id: u32) -> Result<i64, ProgramError> {
        require(self.child_trader.is_owned_by(&PHOENIX_PROGRAM_ID))?;
        let data = self.child_trader.try_borrow_data()?;
        let trader = Trader::try_from_account_bytes(&data).map_err(|_| invalid())?;
        let asset_id = asset_id as u64;
        Ok(trader
            .positions()
            .find(|(id, _)| *id == asset_id)
            .map(|(_, position)| position.base_lot_position().as_inner())
            .unwrap_or(0))
    }

    pub fn position(&self, _market: &MarketSnapshot) -> Result<PositionSnapshot, ProgramError> {
        let base_lots = self.child_base_lots()?;
        let margin = self.view_margin(self.child_trader)?;
        let equity = margin.collateral_quote_lots as i128
            + margin.unrealized_pnl_quote_lots as i128
            + margin.unsettled_funding_quote_lots as i128;
        Ok(PositionSnapshot { base_lots, equity })
    }

    #[inline(never)]
    fn view_margin(
        &self,
        trader: &'a AccountInfo,
    ) -> Result<phoenix_rise::ix::hawkeye::ViewMarginReturn, ProgramError> {
        let view = hawkeye::ViewMargin {
            hawkeye_program: self.hawkeye_program,
            phoenix_program: self.phoenix_program,
            global_config: self.global_config,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
            perp_asset_map: self.perp_asset_map,
            trader,
        };
        let mut scratch = CpiScratch::<MAX_CPI_ACCOUNTS, { hawkeye::ViewMargin::DATA_LEN }>::new(
            self.hawkeye_program,
        );
        view.invoke_and_decode(&mut scratch)
    }

    /// Read a trader header after checking the owner.
    fn with_trader_header<T>(
        account: &AccountInfo,
        f: impl FnOnce(&TraderHeader) -> T,
    ) -> Result<T, ProgramError> {
        require(account.is_owned_by(&PHOENIX_PROGRAM_ID))?;
        let data = account.try_borrow_data()?;
        let header = TraderHeader::try_from_account_bytes(&data).map_err(|_| invalid())?;
        Ok(f(header))
    }

    /// Attach the policy to the authority's Phoenix traders, creating the
    /// isolated child (and its conditional-orders account) when missing.
    ///
    /// Phoenix lets anyone register a trader, or create its conditional-orders
    /// account, for any authority (REVIEW.md H-2). The child's subaccount is
    /// chosen at random by the client so its address is unknown in advance,
    /// and an existing child is used only when it is isolated exactly as this
    /// program would register it; it is synced if not yet enabled.
    pub fn open_trader(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        child_subaccount: u8,
    ) -> Result<TraderKeys, ProgramError> {
        if child_subaccount == PARENT_SUBACCOUNT_INDEX || child_subaccount > MAX_CHILD_SUBACCOUNT {
            return Err(RamphubError::InvalidInstruction.into());
        }
        require_key(
            self.parent_trader,
            &trader_address(authority.key(), PARENT_SUBACCOUNT_INDEX),
        )?;
        require_key(
            self.child_trader,
            &trader_address(authority.key(), child_subaccount),
        )?;
        let conditional_orders = find_program_address(
            &[CONDITIONAL_ORDERS_SEED, self.child_trader.key()],
            &PHOENIX_PROGRAM_ID,
        )
        .0;
        require_key(self.conditional_orders, &conditional_orders)?;

        // The parent must be onboarded, by this instruction if requested
        // (D-007).
        self.onboard_parent(payer, authority)?;
        let parent_ready = Self::with_trader_header(self.parent_trader, |header| {
            header.authority() == authority.key() && header.is_ready()
        })?;
        if !parent_ready {
            return Err(RamphubError::TraderNotReady.into());
        }

        if self.child_trader.data_is_empty() {
            self.register_trader(
                payer,
                authority,
                self.child_trader,
                px::RegisterTraderArgs::new(1, PARENT_SUBACCOUNT_INDEX, child_subaccount)
                    .with_disable_collateral_sweep(true),
            )?;
            self.sync_child(authority, authority_signer)?;
        } else {
            let (isolated, ready) = Self::with_trader_header(self.child_trader, |header| {
                (
                    header.authority() == authority.key()
                        && header.trader_subaccount_index() == child_subaccount
                        && header.max_positions() == 1
                        && header.disable_collateral_sweep(),
                    header.is_ready(),
                )
            })?;
            if !isolated {
                return Err(RamphubError::ChildTraderUnusable.into());
            }
            if !ready {
                self.sync_child(authority, authority_signer)?;
            }
        }
        let child_ready = Self::with_trader_header(self.child_trader, |header| header.is_ready())?;
        if !child_ready {
            return Err(RamphubError::TraderNotReady.into());
        }
        // Syncing copies the parent's preferences onto the child (Phoenix's
        // 2026 upgrade), so disable sweeps explicitly, then make sure it held:
        // the child stays isolated with its money where the trade needs it.
        if !Self::with_trader_header(self.child_trader, |h| h.disable_collateral_sweep())? {
            self.disable_child_sweeps(authority, authority_signer)?;
        }
        if !Self::with_trader_header(self.child_trader, |h| h.disable_collateral_sweep())? {
            return Err(RamphubError::ChildTraderUnusable.into());
        }
        if self.conditional_orders.data_is_empty() {
            self.create_conditional_orders(payer, authority)?;
        } else {
            require(self.conditional_orders.is_owned_by(&PHOENIX_PROGRAM_ID))?;
            let data = self.conditional_orders.try_borrow_data()?;
            let orders = ConditionalOrders::try_from_account_bytes(&data).map_err(|_| invalid())?;
            if !orders.header().validate_trader(self.child_trader.key())
                || orders.header().capacity() < CONDITIONAL_ORDERS_CAPACITY
            {
                return Err(RamphubError::ChildTraderUnusable.into());
            }
        }
        Ok(TraderKeys {
            market: *self.orderbook.key(),
            parent_trader: *self.parent_trader.key(),
            child_trader: *self.child_trader.key(),
        })
    }

    /// Onboard a missing or not yet enabled parent with the requested path.
    /// Does nothing when no onboarding accounts were supplied.
    fn onboard_parent(&self, payer: &AccountInfo, authority: &AccountInfo) -> ProgramResult {
        if matches!(self.onboarding, Onboarding::None) {
            if self.parent_trader.data_is_empty() {
                return Err(RamphubError::TraderNotReady.into());
            }
            return Ok(());
        }
        let missing = self.parent_trader.data_is_empty();
        if !missing && Self::with_trader_header(self.parent_trader, |header| header.is_ready())? {
            return Ok(());
        }
        let (_, bump) = onboarder_address();
        let bump_seed = [bump];
        let seeds = [Seed::from(ONBOARDER_SEED), Seed::from(&bump_seed[..])];
        let signer = [Signer::from(&seeds[..])];
        match &self.onboarding {
            Onboarding::None => Ok(()),
            Onboarding::Delegated {
                onboarder,
                permission,
            } => {
                if missing {
                    self.register_trader(
                        payer,
                        authority,
                        self.parent_trader,
                        px::RegisterTraderArgs::new(
                            PARENT_MAX_POSITIONS as u64,
                            PARENT_SUBACCOUNT_INDEX,
                            PARENT_SUBACCOUNT_INDEX,
                        ),
                    )?;
                    // An ungated exchange registers traders ready to trade
                    // and refuses delegated capability changes.
                    if Self::with_trader_header(self.parent_trader, |header| header.is_ready())? {
                        return Ok(());
                    }
                }
                self.enable_delegated(onboarder, permission, &signer)
            }
            Onboarding::Flight {
                onboarder,
                onboarding_authority,
                risk_permission,
                market_permission,
            } => {
                if !missing {
                    // Flight creates the trader account itself.
                    return Err(RamphubError::TraderNotReady.into());
                }
                self.flight_onboard(
                    payer,
                    authority,
                    [
                        onboarder,
                        onboarding_authority,
                        risk_permission,
                        market_permission,
                    ],
                    &signer,
                )
            }
        }
    }

    #[inline(never)]
    fn register_trader(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
        trader_account: &AccountInfo,
        args: px::RegisterTraderArgs,
    ) -> ProgramResult {
        let register = px::RegisterTrader {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            payer,
            trader: authority,
            trader_account,
            system_program: self.system_program,
        };
        let mut scratch = CpiScratch::<
            { px::RegisterTrader::ACCOUNT_COUNT },
            { px::RegisterTrader::DATA_LEN },
        >::new(self.phoenix_program);
        register.invoke(args, &mut scratch)
    }

    #[inline(never)]
    fn enable_delegated(
        &self,
        onboarder: &AccountInfo,
        permission: &AccountInfo,
        onboarder_signer: &[Signer],
    ) -> ProgramResult {
        let enable = px::SetTraderCapabilitiesDelegated {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            authority: onboarder,
            permission_account: permission,
            trader_account: self.parent_trader,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
        };
        let mut scratch = CpiScratch::<
            MAX_CPI_ACCOUNTS,
            { px::SetTraderCapabilitiesDelegated::DATA_LEN },
        >::new(self.phoenix_program);
        enable.invoke_signed(
            px::SetTraderCapabilitiesDelegatedArgs,
            onboarder_signer,
            &mut scratch,
        )
    }

    /// Flight `onboard_trader`: creates the parent trader and enables it.
    #[inline(never)]
    fn flight_onboard(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
        [
            onboarder,
            onboarding_authority,
            risk_permission,
            market_permission,
        ]: [&AccountInfo; 4],
        onboarder_signer: &[Signer],
    ) -> ProgramResult {
        let flight = self.flight.as_ref().ok_or_else(invalid)?;
        let mut infos: [&AccountInfo; MAX_CPI_ACCOUNTS] = [self.phoenix_program; MAX_CPI_ACCOUNTS];
        let mut metas: [AccountMeta; MAX_CPI_ACCOUNTS] =
            core::array::from_fn(|_| AccountMeta::readonly(self.phoenix_program.key()));
        let fixed: [(&AccountInfo, bool, bool); ONBOARD_TRADER_ACCOUNTS] = [
            (flight.global_state, false, false),
            (self.phoenix_program, false, false),
            (flight.builder_authority, false, false),
            (flight.builder_state, true, false),
            (onboarder, false, true),
            (onboarding_authority, false, false),
            (self.log_authority, false, false),
            (self.global_config, false, false),
            (payer, true, true),
            (authority, false, false),
            (self.parent_trader, true, false),
            (self.system_program, false, false),
            (risk_permission, true, false),
            (market_permission, true, false),
        ];
        let mut count = 0;
        for (account, writable, signer) in fixed.into_iter().chain(
            self.global_trader_index
                .iter()
                .chain(self.active_trader_buffer)
                .map(|account| (account, true, false)),
        ) {
            if count == MAX_CPI_ACCOUNTS {
                return Err(invalid());
            }
            infos[count] = account;
            metas[count] = AccountMeta::new(account.key(), writable, signer);
            count += 1;
        }
        let data = encode_onboard_trader(PARENT_MAX_POSITIONS, 0);
        let instruction = Instruction {
            program_id: flight.program.key(),
            accounts: &metas[..count],
            data: &data,
        };
        slice_invoke_signed(&instruction, &infos[..count], onboarder_signer)
    }

    /// Phoenix `update_trader_preference_bits` on the child: no permissionless
    /// sweeps (`phoenix_preferences`).
    #[inline(never)]
    fn disable_child_sweeps(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
    ) -> ProgramResult {
        let data = super::phoenix_preferences::disable_collateral_sweep_data();
        let metas = [
            AccountMeta::readonly(self.phoenix_program.key()),
            AccountMeta::readonly(self.log_authority.key()),
            AccountMeta::readonly(self.global_config.key()),
            AccountMeta::readonly_signer(authority.key()),
            AccountMeta::readonly(authority.key()),
            AccountMeta::writable(self.child_trader.key()),
        ];
        let infos = [
            self.phoenix_program,
            self.log_authority,
            self.global_config,
            authority,
            authority,
            self.child_trader,
        ];
        let instruction = Instruction {
            program_id: self.phoenix_program.key(),
            accounts: &metas,
            data: &data,
        };
        slice_invoke_signed(&instruction, &infos, authority_signer)
    }

    #[inline(never)]
    fn sync_child(&self, authority: &AccountInfo, authority_signer: &[Signer]) -> ProgramResult {
        let sync = px::SyncParentToChild {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader_wallet: authority,
            parent_trader_account: self.parent_trader,
            child_trader_account: self.child_trader,
            global_trader_index: self.global_trader_index,
        };
        let mut scratch = CpiScratch::<MAX_CPI_ACCOUNTS, { px::SyncParentToChild::DATA_LEN }>::new(
            self.phoenix_program,
        );
        sync.invoke_signed(px::SyncParentToChildArgs, authority_signer, &mut scratch)
    }

    #[inline(never)]
    fn create_conditional_orders(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
    ) -> ProgramResult {
        let create = px::CreateConditionalOrdersAccount {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            payer,
            trader_wallet: authority,
            trader_account: self.child_trader,
            trader_conditional_orders: self.conditional_orders,
            system_program: self.system_program,
        };
        let mut scratch = CpiScratch::<
            { px::CreateConditionalOrdersAccount::ACCOUNT_COUNT },
            { px::CreateConditionalOrdersAccount::DATA_LEN },
        >::new(self.phoenix_program);
        create.invoke(
            px::CreateConditionalOrdersAccountArgs {
                capacity: CONDITIONAL_ORDERS_CAPACITY,
            },
            &mut scratch,
        )
    }

    /// Create `wallet`'s associated token account for `mint` if missing.
    #[inline(never)]
    fn create_ata(
        &self,
        payer: &AccountInfo,
        ata: &AccountInfo,
        wallet: &AccountInfo,
        mint: &AccountInfo,
        token_program: &AccountInfo,
    ) -> ProgramResult {
        let funding = self.funding()?;
        let metas = [
            AccountMeta::new(payer.key(), true, true),
            AccountMeta::new(ata.key(), true, false),
            AccountMeta::new(wallet.key(), false, false),
            AccountMeta::new(mint.key(), false, false),
            AccountMeta::new(self.system_program.key(), false, false),
            AccountMeta::new(token_program.key(), false, false),
        ];
        let instruction = Instruction {
            program_id: funding.associated_token_program.key(),
            accounts: &metas,
            data: &[ATA_CREATE_IDEMPOTENT],
        };
        invoke(
            &instruction,
            &[payer, ata, wallet, mint, self.system_program, token_program],
        )
    }

    /// The authority's token account `account` must hold `mint`.
    fn authority_token_balance(
        account: &AccountInfo,
        authority: &AccountInfo,
        mint: &AccountInfo,
    ) -> Result<u64, ProgramError> {
        let (account_mint, account_owner, amount) = token_account(account)?;
        require(&account_mint == mint.key() && &account_owner == authority.key())?;
        Ok(amount)
    }

    /// Move `amount` of the owner's USDC into the child trader as Phoenix
    /// collateral.
    pub fn deposit(
        &self,
        owner: &AccountInfo,
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        amount: u64,
    ) -> ProgramResult {
        let funding = self.funding()?;
        self.create_ata(
            owner,
            funding.authority_usdc,
            authority,
            funding.usdc_mint,
            token_program,
        )?;
        self.create_ata(
            owner,
            funding.authority_phoenix,
            authority,
            funding.canonical_mint,
            token_program,
        )?;
        pinocchio_token::instructions::Transfer {
            from: owner_collateral,
            to: funding.authority_usdc,
            authority: owner,
            amount,
        }
        .invoke()?;
        self.ember_deposit(authority, authority_signer, token_program, amount)?;
        let canonical = Self::authority_token_balance(
            funding.authority_phoenix,
            authority,
            funding.canonical_mint,
        )?;
        if canonical == 0 {
            return Err(RamphubError::InvalidAmount.into());
        }
        self.phoenix_deposit(authority, authority_signer, token_program, canonical)
    }

    #[inline(never)]
    fn ember_deposit(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        token_program: &AccountInfo,
        amount: u64,
    ) -> ProgramResult {
        let funding = self.funding()?;
        let deposit = ember::EmberDeposit {
            ember_program: funding.ember_program,
            trader: authority,
            ember_state: funding.ember_state,
            usdc_mint: funding.usdc_mint,
            canonical_mint: funding.canonical_mint,
            trader_usdc_account: funding.authority_usdc,
            trader_phoenix_account: funding.authority_phoenix,
            ember_vault: funding.ember_vault,
            token_program,
        };
        let mut scratch = CpiScratch::<
            { ember::EmberDeposit::ACCOUNT_COUNT },
            { ember::EmberDeposit::DATA_LEN },
        >::new(funding.ember_program);
        deposit.invoke_signed(
            ember::EmberDepositArgs { amount },
            authority_signer,
            &mut scratch,
        )
    }

    #[inline(never)]
    fn phoenix_deposit(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        token_program: &AccountInfo,
        amount: u64,
    ) -> ProgramResult {
        let funding = self.funding()?;
        let deposit = px::PhoenixDeposit {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader: authority,
            trader_token_account: funding.authority_phoenix,
            trader_account: self.child_trader,
            global_vault: funding.global_vault,
            token_program,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
            permission_account: None,
        };
        let mut scratch = CpiScratch::<MAX_CPI_ACCOUNTS, { px::PhoenixDeposit::DATA_LEN }>::new(
            self.phoenix_program,
        );
        deposit.invoke_signed(
            px::PhoenixDepositArgs { amount },
            authority_signer,
            &mut scratch,
        )
    }

    /// Immediate-or-cancel market order from the child trader. The fill is
    /// measured from the child's position before and after.
    pub fn place_order(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        request: OrderRequest,
    ) -> Result<Fill, ProgramError> {
        if request.base_lots == 0 {
            return Ok(Fill::default());
        }
        let before = self.child_base_lots()?;
        self.market_order(authority, authority_signer, request)?;
        let after = self.child_base_lots()?;
        Ok(Fill {
            base_lots: after.abs_diff(before),
        })
    }

    fn market_order(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        request: OrderRequest,
    ) -> ProgramResult {
        match &self.flight {
            // Flight then moves the builder fee out of the child's
            // collateral, which Phoenix refuses within its deposit cooldown.
            // No resize (least of all a step down) may wait for a fee, so the
            // fee is waived until the cooldown ends (D-020).
            Some(flight) if !self.in_deposit_cooldown()? => {
                self.flight_market_order(flight, authority, authority_signer, request)
            }
            // Orders that add risk go through Flight when the config enables
            // it; orders that only reduce risk may go straight to Phoenix, so
            // a bad builder setting or a Flight outage can never stop a step
            // down, a pullback cap or a past-stop close (REVIEW.md M-1).
            None if self.flight_required && !request.reduce_only => {
                Err(RamphubError::FlightRequired.into())
            }
            _ => self.native_market_order(authority, authority_signer, request),
        }
    }

    /// The market order wrapped in Flight `proxy_instruction_with_fee_override`
    /// so the builder fee configured by the admin (at most
    /// `MAX_FLIGHT_FEE_BPS`) is charged on the fill.
    #[inline(never)]
    fn flight_market_order(
        &self,
        flight: &Flight<'a>,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        request: OrderRequest,
    ) -> ProgramResult {
        let mut data = [0u8; PROXY_PREFIX_LEN + MARKET_ORDER_MAX_LEN];
        let prefix = encode_proxy_prefix(flight.fee_bps as u64, &mut data);
        let len = prefix + encode_market_order(&request, &mut data[prefix..]);

        let mut infos: [&AccountInfo; MAX_CPI_ACCOUNTS] = [self.phoenix_program; MAX_CPI_ACCOUNTS];
        let mut metas: [AccountMeta; MAX_CPI_ACCOUNTS] =
            core::array::from_fn(|_| AccountMeta::readonly(self.phoenix_program.key()));
        // Flight accounts, then `PlaceMarketOrder`'s accounts verbatim.
        let flight_accounts: [(&AccountInfo, bool, bool); PROXY_ACCOUNTS] = [
            (flight.global_state, false, false),
            (self.phoenix_program, false, false),
            (flight.builder_authority, false, false),
            (flight.builder_trader_account, true, false),
            (flight.builder_state, false, false),
            (authority, false, false),
        ];
        let order_accounts: [(&AccountInfo, bool, bool); 6] = [
            (self.phoenix_program, false, false),
            (self.log_authority, false, false),
            (self.global_config, true, false),
            (authority, false, true),
            (self.child_trader, true, false),
            (self.perp_asset_map, true, false),
        ];
        let book_accounts: [(&AccountInfo, bool, bool); 2] = [
            (self.orderbook, true, false),
            (self.spline_collection, true, false),
        ];
        let mut count = 0;
        for (account, writable, signer) in flight_accounts
            .into_iter()
            .chain(order_accounts)
            .chain(
                self.global_trader_index
                    .iter()
                    .chain(self.active_trader_buffer)
                    .map(|account| (account, true, false)),
            )
            .chain(book_accounts)
        {
            if count == MAX_CPI_ACCOUNTS {
                return Err(invalid());
            }
            infos[count] = account;
            metas[count] = AccountMeta::new(account.key(), writable, signer);
            count += 1;
        }
        let instruction = Instruction {
            program_id: flight.program.key(),
            accounts: &metas[..count],
            data: &data[..len],
        };
        slice_invoke_signed(&instruction, &infos[..count], authority_signer)
    }

    #[inline(never)]
    fn native_market_order(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        request: OrderRequest,
    ) -> ProgramResult {
        let order = px::PlaceMarketOrder {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader: authority,
            trader_account: self.child_trader,
            perp_asset_map: self.perp_asset_map,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
            orderbook: self.orderbook,
            spline_collection: self.spline_collection,
        };
        let mut scratch =
            CpiScratch::<MAX_CPI_ACCOUNTS, { px::PlaceMarketOrder::MAX_DATA_LEN }>::new(
                self.phoenix_program,
            );
        order.invoke_signed(
            px::PlaceMarketOrderArgs {
                side: if request.buy {
                    PhoenixSide::Bid
                } else {
                    PhoenixSide::Ask
                },
                price_in_ticks: Some(request.limit_price),
                num_base_lots: request.base_lots,
                num_quote_lots: None,
                min_base_lots_to_fill: 0,
                min_quote_lots_to_fill: 0,
                self_trade_behavior: SelfTradeBehavior::CancelProvide,
                match_limit: None,
                client_order_id: 0,
                last_valid_slot: None,
                order_flags: if request.reduce_only {
                    OrderFlags::ReduceOnly
                } else {
                    OrderFlags::None
                },
                cancel_existing: false,
            },
            authority_signer,
            &mut scratch,
        )
    }

    /// Replace the floor (and take-profit) with one position conditional
    /// order covering 100% of the position, whatever its size when it fires.
    pub fn set_floor(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        request: FloorRequest,
    ) -> ProgramResult {
        self.cancel_floor(authority, authority_signer)?;
        // Closing trades sell a long and buy back a short.
        let (trade_side, buy) = match request.side {
            Side::Long => (PhoenixSide::Ask, false),
            Side::Short => (PhoenixSide::Bid, true),
        };
        let leg = |direction: Direction, trigger: u64, execution: u64| {
            TriggerOrderParams::new(
                direction,
                trade_side,
                StopLossOrderKind::IOC,
                trigger,
                execution.max(1),
            )
        };
        // The stop must fill on a gap, down to where the position would be
        // liquidated anyway (`stop_execution_price`, REVIEW.md M-4); the
        // take-profit may wait for a better price.
        let stop = Some(match request.side {
            Side::Long => leg(
                Direction::LessThan,
                request.stop_price,
                request.stop_execution_price,
            ),
            Side::Short => leg(
                Direction::GreaterThan,
                request.stop_price,
                request.stop_execution_price,
            ),
        });
        let take_profit = (request.take_profit_price != 0).then(|| {
            let execution =
                slippage_limit(request.take_profit_price, buy, request.max_slippage_bps);
            match request.side {
                Side::Long => leg(Direction::GreaterThan, request.take_profit_price, execution),
                Side::Short => leg(Direction::LessThan, request.take_profit_price, execution),
            }
        });
        let (greater, less) = match request.side {
            Side::Long => (take_profit, stop),
            Side::Short => (stop, take_profit),
        };
        self.place_conditional(payer, authority, authority_signer, greater, less)
    }

    /// Place the 100% position conditional order. Encoded in place rather
    /// than through the Rise CPI wrapper, which drops the system program
    /// (see `phoenix_conditional`).
    #[inline(never)]
    fn place_conditional(
        &self,
        payer: &AccountInfo,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        greater: Option<TriggerOrderParams>,
        less: Option<TriggerOrderParams>,
    ) -> ProgramResult {
        let mut data = [0u8; POSITION_CONDITIONAL_MAX_LEN];
        let len = encode_position_conditional(self.asset_id, greater, less, 100, &mut data);

        let mut infos: [&AccountInfo; MAX_CPI_ACCOUNTS] = [self.phoenix_program; MAX_CPI_ACCOUNTS];
        let mut metas: [AccountMeta; MAX_CPI_ACCOUNTS] =
            core::array::from_fn(|_| AccountMeta::readonly(self.phoenix_program.key()));
        // `(account, writable, signer)` in the order of the Rise builder.
        let head: [(&AccountInfo, bool, bool); 6] = [
            (self.phoenix_program, false, false),
            (self.log_authority, false, false),
            (self.global_config, false, false),
            (payer, true, true),
            (self.child_trader, true, false),
            (self.perp_asset_map, true, false),
        ];
        let tail: [(&AccountInfo, bool, bool); POSITION_CONDITIONAL_ACCOUNTS - 6] = [
            (self.orderbook, true, false),
            (self.spline_collection, true, false),
            (authority, false, true),
            (self.conditional_orders, true, false),
            (self.system_program, false, false),
        ];
        let mut count = 0;
        for (account, writable, signer) in head
            .into_iter()
            .chain(
                self.global_trader_index
                    .iter()
                    .chain(self.active_trader_buffer)
                    .map(|account| (account, true, false)),
            )
            .chain(tail)
        {
            if count == MAX_CPI_ACCOUNTS {
                return Err(invalid());
            }
            infos[count] = account;
            metas[count] = AccountMeta::new(account.key(), writable, signer);
            count += 1;
        }
        let instruction = Instruction {
            program_id: self.phoenix_program.key(),
            accounts: &metas[..count],
            data: &data[..len],
        };
        slice_invoke_signed(&instruction, &infos[..count], authority_signer)
    }

    /// Cancel every active conditional order of this market. A no-op when
    /// none is active (for example after the floor already fired).
    pub fn cancel_floor(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
    ) -> ProgramResult {
        self.require_market()?;
        if self.conditional_orders.data_is_empty() {
            // Nothing to cancel only if this is the child's own account: an
            // empty substitute must not skip the cancel (REVIEW.md I-1).
            let conditional_orders = find_program_address(
                &[CONDITIONAL_ORDERS_SEED, self.child_trader.key()],
                &PHOENIX_PROGRAM_ID,
            )
            .0;
            return require_key(self.conditional_orders, &conditional_orders);
        }
        require(self.conditional_orders.is_owned_by(&PHOENIX_PROGRAM_ID))?;
        let mut indexes = [0u8; CONDITIONAL_ORDERS_CAPACITY as usize];
        let mut count = 0;
        {
            let data = self.conditional_orders.try_borrow_data()?;
            let orders = ConditionalOrders::try_from_account_bytes(&data).map_err(|_| invalid())?;
            require(orders.header().validate_trader(self.child_trader.key()))?;
            for (index, order) in orders.iter().enumerate().skip(1) {
                let order = order.map_err(|_| invalid())?;
                if order.is_active() && order.asset_id() == self.asset_id {
                    if count == indexes.len() {
                        return Err(invalid());
                    }
                    indexes[count] = u8::try_from(index).map_err(|_| invalid())?;
                    count += 1;
                }
            }
        }
        for &index in &indexes[..count] {
            self.cancel_conditional(authority, authority_signer, index)?;
        }
        Ok(())
    }

    #[inline(never)]
    fn cancel_conditional(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        index: u8,
    ) -> ProgramResult {
        let cancel = px::CancelConditionalOrder {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader_account: self.child_trader,
            trader_wallet: authority,
            orderbook: self.orderbook,
            trader_conditional_orders: self.conditional_orders,
        };
        let mut scratch = CpiScratch::<
            { px::CancelConditionalOrder::ACCOUNT_COUNT },
            { px::CancelConditionalOrder::DATA_LEN },
        >::new(self.phoenix_program);
        cancel.invoke_signed(
            px::CancelConditionalOrderArgs {
                conditional_order_index: index,
                disable_first: true,
                disable_second: true,
            },
            authority_signer,
            &mut scratch,
        )
    }

    /// Sweep the child into the parent, withdraw everything withdrawable,
    /// convert it back to USDC and send it to the owner's account. Returns
    /// the USDC sent. Requires a flat position.
    ///
    /// If Phoenix queues the withdrawal, the tokens arrive later and the
    /// owner collects them by calling `close_policy` again (D-017).
    pub fn withdraw_all(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
    ) -> Result<Withdrawal, ProgramError> {
        self.funding()?;
        let open = if self.market_active {
            self.child_base_lots()? != 0
        } else {
            // A closed market: no position may remain in any asset.
            !self.child_is_flat()?
        };
        if open {
            return Err(RamphubError::PositionStillOpen.into());
        }
        self.sweep_child(authority, authority_signer)?;
        let margin = self.view_margin(self.parent_trader)?;
        let withdrawable = (margin.free_collateral_quote_lots.max(0) as u64)
            .min(margin.withdrawable_collateral_quote_lots);
        // Phoenix rejects withdrawals within its deposit cooldown instead of
        // queueing them, which would also undo the position close. Leave
        // the collateral in the parent until a later close (D-017).
        let pending = withdrawable > 0 && self.in_deposit_cooldown()?;
        if withdrawable > 0 && !pending {
            self.phoenix_withdraw(authority, authority_signer, token_program, withdrawable)?;
        }
        let usdc =
            self.forward_to_owner(authority, authority_signer, owner_collateral, token_program)?;
        Ok(Withdrawal {
            forwarded: usdc,
            pending,
        })
    }

    /// Unwrap what Phoenix paid out to the authority and send it, as USDC,
    /// to the owner's account; returns the USDC forwarded.
    fn forward_to_owner(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
    ) -> Result<u64, ProgramError> {
        let funding = self.funding()?;
        let canonical = Self::authority_token_balance(
            funding.authority_phoenix,
            authority,
            funding.canonical_mint,
        )?;
        if canonical > 0 {
            pinocchio_token::instructions::Approve {
                source: funding.authority_phoenix,
                delegate: funding.ember_state,
                authority,
                amount: canonical,
            }
            .invoke_signed(authority_signer)?;
            self.ember_withdraw(authority, authority_signer, token_program, canonical)?;
        }
        let usdc =
            Self::authority_token_balance(funding.authority_usdc, authority, funding.usdc_mint)?;
        if usdc > 0 {
            pinocchio_token::instructions::Transfer {
                from: funding.authority_usdc,
                to: owner_collateral,
                authority,
                amount: usdc,
            }
            .invoke_signed(authority_signer)?;
        }
        Ok(usdc)
    }

    /// Withdraw up to `amount` quote lots of the child's collateral to the
    /// owner while its position stays open (D-053): moved to the parent with
    /// Phoenix's `transfer_collateral`, withdrawn and unwrapped. Capped at
    /// what Phoenix lets leave the child now; within the deposit cooldown,
    /// when Phoenix refuses withdrawals, nothing moves (`WithdrawalPending`).
    /// Returns the USDC forwarded.
    pub fn withdraw_amount(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        owner_collateral: &AccountInfo,
        token_program: &AccountInfo,
        amount: u64,
    ) -> Result<u64, ProgramError> {
        self.funding()?;
        if self.in_deposit_cooldown()? {
            return Err(RamphubError::WithdrawalPending.into());
        }
        let margin = self.view_margin(self.child_trader)?;
        let available = (margin.free_collateral_quote_lots.max(0) as u64)
            .min(margin.withdrawable_collateral_quote_lots);
        let amount = amount.min(available);
        if amount == 0 {
            return Ok(0);
        }
        self.transfer_child_to_parent(authority, authority_signer, amount)?;
        self.phoenix_withdraw(authority, authority_signer, token_program, amount)?;
        self.forward_to_owner(authority, authority_signer, owner_collateral, token_program)
    }

    #[inline(never)]
    fn transfer_child_to_parent(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        amount: u64,
    ) -> ProgramResult {
        let transfer = px::TransferCollateral {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader: authority,
            src_trader_account: self.child_trader,
            dst_trader_account: self.parent_trader,
            perp_asset_map: self.perp_asset_map,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
            permission_account: None,
        };
        let mut scratch = CpiScratch::<MAX_CPI_ACCOUNTS, { px::TransferCollateral::DATA_LEN }>::new(
            self.phoenix_program,
        );
        transfer.invoke_signed(
            px::TransferCollateralArgs { amount },
            authority_signer,
            &mut scratch,
        )
    }

    /// Whether the parent or child deposited within Phoenix's deposit
    /// cooldown, so Phoenix would refuse to move their collateral out (a
    /// withdrawal or a Flight fee transfer).
    fn in_deposit_cooldown(&self) -> Result<bool, ProgramError> {
        let cooldown = self.global_keys()?.deposit_cooldown_slots;
        if cooldown == 0 {
            return Ok(false);
        }
        let last_deposit = Self::with_trader_header(self.parent_trader, |h| h.last_deposit_slot())?
            .max(Self::with_trader_header(self.child_trader, |h| {
                h.last_deposit_slot()
            })?);
        let slot = Clock::get()?.slot;
        Ok(slot < last_deposit.saturating_add(cooldown))
    }

    #[inline(never)]
    fn sweep_child(&self, authority: &AccountInfo, authority_signer: &[Signer]) -> ProgramResult {
        let sweep = px::TransferCollateralChildToParent {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader: authority,
            child_trader_account: self.child_trader,
            parent_trader_account: self.parent_trader,
            perp_asset_map: self.perp_asset_map,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
        };
        let mut scratch = CpiScratch::<
            MAX_CPI_ACCOUNTS,
            { px::TransferCollateralChildToParent::DATA_LEN },
        >::new(self.phoenix_program);
        sweep.invoke_signed(
            px::TransferCollateralChildToParentArgs,
            authority_signer,
            &mut scratch,
        )
    }

    #[inline(never)]
    fn phoenix_withdraw(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        token_program: &AccountInfo,
        amount: u64,
    ) -> ProgramResult {
        let funding = self.funding()?;
        let withdraw = px::PhoenixWithdraw {
            phoenix_program: self.phoenix_program,
            log_authority: self.log_authority,
            global_config: self.global_config,
            trader: authority,
            trader_account: self.parent_trader,
            perp_asset_map: self.perp_asset_map,
            global_vault: funding.global_vault,
            trader_token_account: funding.authority_phoenix,
            token_program,
            global_trader_index: self.global_trader_index,
            active_trader_buffer: self.active_trader_buffer,
            withdraw_queue: funding.withdraw_queue,
        };
        let mut scratch = CpiScratch::<MAX_CPI_ACCOUNTS, { px::PhoenixWithdraw::DATA_LEN }>::new(
            self.phoenix_program,
        );
        withdraw.invoke_signed(
            px::PhoenixWithdrawArgs { amount },
            authority_signer,
            &mut scratch,
        )
    }

    #[inline(never)]
    fn ember_withdraw(
        &self,
        authority: &AccountInfo,
        authority_signer: &[Signer],
        token_program: &AccountInfo,
        amount: u64,
    ) -> ProgramResult {
        let funding = self.funding()?;
        let withdraw = ember::EmberWithdraw {
            ember_program: funding.ember_program,
            trader: authority,
            ember_state: funding.ember_state,
            usdc_mint: funding.usdc_mint,
            canonical_mint: funding.canonical_mint,
            trader_usdc_account: funding.authority_usdc,
            trader_phoenix_account: funding.authority_phoenix,
            ember_vault: funding.ember_vault,
            token_program,
        };
        let mut scratch = CpiScratch::<
            { ember::EmberWithdraw::ACCOUNT_COUNT },
            { ember::EmberWithdraw::MAX_DATA_LEN },
        >::new(funding.ember_program);
        withdraw.invoke_signed(
            ember::EmberWithdrawArgs {
                amount: Some(amount),
            },
            authority_signer,
            &mut scratch,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise::ix::constants as rise;

    /// Rise resolves its addresses (and the PDAs below) from `PHOENIX_ENV`;
    /// the build picks ours with the `phoenix-beta` feature. They must agree,
    /// or the address tests would compare one deployment with the other.
    #[test]
    fn build_and_rise_target_the_same_deployment() {
        let rise_beta = std::env::var("PHOENIX_ENV")
            .map(|v| v.trim().eq_ignore_ascii_case("beta"))
            .unwrap_or(false);
        assert_eq!(
            cfg!(feature = "phoenix-beta"),
            rise_beta,
            "test the phoenix-beta build with PHOENIX_ENV=beta, and the default build without it"
        );
    }

    #[test]
    fn hard_coded_addresses_match_rise() {
        let addresses = rise::phoenix_instruction_addresses();
        let expected = if cfg!(feature = "phoenix-beta") {
            rise::BETA_PHOENIX_INSTRUCTION_ADDRESSES
        } else {
            rise::PROD_PHOENIX_INSTRUCTION_ADDRESSES
        };
        assert_eq!(addresses, expected);
        assert_eq!(PHOENIX_PROGRAM_ID, addresses.program_id.to_bytes());
        assert_eq!(PHOENIX_LOG_AUTHORITY, addresses.log_authority.to_bytes());
        assert_eq!(
            PHOENIX_GLOBAL_CONFIG,
            addresses.global_configuration.to_bytes()
        );
        assert_eq!(
            HAWKEYE_PROGRAM_ID,
            phoenix_rise::ix::HAWKEYE_PROGRAM_ID.to_bytes()
        );
        assert_eq!(EMBER_PROGRAM_ID, rise::EMBER_PROGRAM_ID.to_bytes());
        assert_eq!(
            EMBER_STATE,
            rise::get_ember_state_address().unwrap().to_bytes()
        );
        assert_eq!(
            EMBER_VAULT,
            rise::get_ember_vault_address().unwrap().to_bytes()
        );
        assert_eq!(
            ASSOCIATED_TOKEN_PROGRAM_ID,
            rise::ASSOCIATED_TOKEN_PROGRAM_ID.to_bytes()
        );
    }

    #[test]
    fn conditional_orders_address_matches_rise() {
        use solana_pubkey::Pubkey as SolanaPubkey;
        let child = [9u8; 32];
        let program = SolanaPubkey::new_from_array(PHOENIX_PROGRAM_ID);
        let ours =
            SolanaPubkey::find_program_address(&[CONDITIONAL_ORDERS_SEED, &child], &program).0;
        let theirs =
            rise::get_conditional_orders_address(&SolanaPubkey::new_from_array(child)).unwrap();
        assert_eq!(ours, theirs);
    }
}
