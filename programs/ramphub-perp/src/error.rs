//! Program error codes.
//!
//! Codes `6000..` are program errors. Curve validation errors are reported as
//! `6100 + CurveError::code()` so clients can map them back to the shared
//! curve-math error names.

use curve_math::CurveError;
use pinocchio::program_error::ProgramError;

/// Offset added to curve-math error codes.
pub const CURVE_ERROR_BASE: u32 = 6100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum RamphubError {
    InvalidInstruction = 6000,
    InvalidAccountKey = 6001,
    InvalidAccountOwner = 6002,
    InvalidAccountData = 6003,
    MissingSigner = 6004,
    NotOwner = 6005,
    NotAdmin = 6006,
    PolicyNotActive = 6007,
    PolicyNotClosed = 6008,
    StalePrice = 6009,
    NothingToDo = 6010,
    AlreadyResizedThisSlot = 6011,
    OrderNotFilled = 6012,
    InvalidCollateralAccount = 6013,
    InvalidAmount = 6014,
    NewPoliciesPaused = 6015,
    FeeTooHigh = 6016,
    InvalidConfig = 6017,
    MathOverflow = 6018,
    InvalidSide = 6019,
    TipVaultUnderfunded = 6020,
    PositionStillOpen = 6021,
    EntryPriceOutOfBounds = 6022,
    VenueUnavailable = 6023,
    TraderNotReady = 6024,
    InvalidVenueAccounts = 6025,
    SlippageTooHigh = 6026,
    InsufficientLiquidity = 6027,
    MarginExceeded = 6028,
    InvalidEventAuthority = 6029,
    /// Flight is enabled in the config but the venue accounts omit it.
    FlightRequired = 6030,
    /// The exchange holds the collateral until its deposit cooldown ends;
    /// closing again afterwards forwards it to the owner.
    WithdrawalPending = 6031,
    /// The child trader or its conditional-orders account already exists
    /// and is not set up the way this program sets it up (anyone can
    /// register them, REVIEW.md H-2); open again with another subaccount.
    ChildTraderUnusable = 6032,
    /// Leverage changes only at the owner's marks, so the rebalancing band
    /// must be 0 (D-051).
    BandNotSupported = 6033,
    /// A limit entry's price must be below the mark for a long and above it
    /// for a short (otherwise it would fill now: open at the market).
    InvalidLimitPrice = 6034,
    /// The curve's safety margin is below the program's minimum, which
    /// leaves room for fees, funding and slippage (D-060).
    SafetyMarginTooLow = 6035,
    /// Phoenix's mark is more than 1% from the outside spot price, or no
    /// outside price is fresh; a permissionless step waits (D-064).
    PriceUnconfirmed = 6036,
}

impl From<RamphubError> for ProgramError {
    fn from(error: RamphubError) -> Self {
        ProgramError::Custom(error as u32)
    }
}

/// Map a curve-math validation failure to a program error.
pub fn curve_error(error: CurveError) -> ProgramError {
    ProgramError::Custom(CURVE_ERROR_BASE + error.code())
}
