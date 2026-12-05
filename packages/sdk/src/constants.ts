/**
 * Program id, discriminators, seeds and error codes. Checked against
 * `test-vectors/program-codec.json`, which the program's test suite generates.
 */

import { address, type Address } from "@solana/kit";

import { hexToBytes } from "./codec";

export const PROGRAM_ID: Address = address("i7AHKM62Pzuxq1sAPQ3dDFVcG441BWxSXoejJcHWPpc");

export const SEEDS = {
  config: "config",
  policy: "policy",
  authority: "authority",
  tipVault: "tip_vault",
  eventAuthority: "__event_authority",
  onboarder: "onboarder",
} as const;

/** `sha256("global:<name>")[..8]`. */
export const INSTRUCTION_DISCRIMINATORS = {
  initializeConfig: hexToBytes("d07f1501c2bec446"),
  updateConfig: hexToBytes("1d9efcbf0a53db63"),
  setAdmin: hexToBytes("fba300345bc2bb5c"),
  createPolicy: hexToBytes("1b51211bc467f635"),
  rebalance: hexToBytes("6c9e4d09d234583e"),
  updateCurve: hexToBytes("e43562cdf5e46331"),
  closePolicy: hexToBytes("372af8e5de8a1afc"),
  partialClose: hexToBytes("1ab617dac9ec7e6b"),
  topUpTips: hexToBytes("609361d72109361d"),
  withdrawTips: hexToBytes("6bc0e444a578a417"),
  emitEvent: hexToBytes("5285bc88a78bd134"),
  stubInitMarket: hexToBytes("468b0ebd2ce05d21"),
  stubSetPrice: hexToBytes("9cd70e0207338d54"),
  stubSetLiquidity: hexToBytes("ab56b4e1c2e85831"),
  stubTrigger: hexToBytes("880c72eb39f6629d"),
} as const;

/** `sha256("account:<Name>")[..8]`. */
export const ACCOUNT_DISCRIMINATORS = {
  config: hexToBytes("9b0caae01efacc82"),
  policy: hexToBytes("de8707a3ebb12144"),
  stubMarket: hexToBytes("8340f092190ce403"),
  stubTrader: hexToBytes("ce7a5dfcf740927a"),
} as const;

/** `sha256("event:Step")[..8]`. */
export const STEP_EVENT_DISCRIMINATOR = hexToBytes("a1802695765bad7d");

export const POLICY_SIZE = 696;
export const CONFIG_SIZE = 248;
export const STEP_EVENT_SIZE = 128;
export const MAX_CHECKPOINTS = 16;
/** Highest builder fee the admin can configure. */
export const MAX_FLIGHT_FEE_BPS = 10;
/** Highest slippage an owner may accept on their own close. */
export const MAX_SLIPPAGE_BPS = 1_000;
/**
 * Highest slippage a policy may store. It bounds every order a
 * permissionless caller can trigger (REVIEW.md L-6).
 */
export const MAX_POLICY_SLIPPAGE_BPS = 300;

export enum PolicyStatus {
  Active = 0,
  Closing = 1,
  Closed = 2,
  /** A limit entry waiting for its price (D-052). */
  Pending = 3,
}

export enum StepAction {
  Open = 0,
  StepDown = 1,
  StepUp = 2,
  BandRebalance = 3,
  PullbackCap = 4,
  PullbackRelease = 5,
  PeakUpdate = 6,
  FloorHit = 7,
  TakeProfitHit = 8,
  Close = 9,
  CurveUpdate = 10,
  Withdraw = 11,
  LimitPlaced = 12,
  PartialClose = 13,
}

export const STEP_ACTION_LABELS: Record<StepAction, string> = {
  [StepAction.Open]: "Opened",
  [StepAction.StepDown]: "Stepped down",
  [StepAction.StepUp]: "Stepped up",
  [StepAction.BandRebalance]: "Rebalanced",
  [StepAction.PullbackCap]: "Pullback cap",
  [StepAction.PullbackRelease]: "Pullback released",
  [StepAction.PeakUpdate]: "New peak",
  [StepAction.FloorHit]: "Floor hit",
  [StepAction.TakeProfitHit]: "Take-profit hit",
  [StepAction.Close]: "Closed",
  [StepAction.CurveUpdate]: "Curve edited",
  [StepAction.Withdraw]: "Late withdrawal",
  [StepAction.LimitPlaced]: "Limit placed",
  [StepAction.PartialClose]: "Took out part",
};

/** Program error codes (`6000..`) with a short explanation for people. */
export const PROGRAM_ERRORS = {
  InvalidInstruction: { code: 6000, message: "The instruction data is malformed." },
  InvalidAccountKey: { code: 6001, message: "An account address does not match." },
  InvalidAccountOwner: { code: 6002, message: "An account is owned by the wrong program." },
  InvalidAccountData: { code: 6003, message: "An account has unexpected data." },
  MissingSigner: { code: 6004, message: "A required signature is missing." },
  NotOwner: { code: 6005, message: "Only the policy owner can do this." },
  NotAdmin: { code: 6006, message: "Only the admin can do this." },
  PolicyNotActive: { code: 6007, message: "The policy is no longer active." },
  PolicyNotClosed: { code: 6008, message: "Close the policy first." },
  StalePrice: { code: 6009, message: "The market price is stale; try again in a moment." },
  NothingToDo: { code: 6010, message: "Nothing to do at the current price." },
  AlreadyResizedThisSlot: { code: 6011, message: "Already resized in this slot." },
  OrderNotFilled: { code: 6012, message: "The order did not fill within the slippage limit." },
  InvalidCollateralAccount: {
    code: 6013,
    message: "Use a USDC account owned by the policy owner.",
  },
  InvalidAmount: { code: 6014, message: "The amount is invalid." },
  NewPoliciesPaused: { code: 6015, message: "Opening new positions is paused." },
  FeeTooHigh: { code: 6016, message: "The fee is above the allowed maximum." },
  InvalidConfig: { code: 6017, message: "The configuration is invalid." },
  MathOverflow: { code: 6018, message: "A value is too large." },
  InvalidSide: { code: 6019, message: "The side must be long or short." },
  TipVaultUnderfunded: {
    code: 6020,
    message: "The crank tip deposit must cover at least the rent-exempt minimum.",
  },
  PositionStillOpen: { code: 6021, message: "The position is still open." },
  EntryPriceOutOfBounds: {
    code: 6022,
    message: "The price moved outside your entry range before the transaction landed.",
  },
  VenueUnavailable: { code: 6023, message: "The exchange is unavailable in this build." },
  TraderNotReady: {
    code: 6024,
    message: "The Phoenix trading account for this position is not onboarded yet.",
  },
  InvalidVenueAccounts: { code: 6025, message: "The exchange accounts do not match." },
  SlippageTooHigh: {
    code: 6026,
    message: "Slippage can be at most 3% for a trade's orders and 10% for closing it.",
  },
  InsufficientLiquidity: {
    code: 6027,
    message: "Not enough liquidity to close within the slippage limit; raise it or retry.",
  },
  MarginExceeded: { code: 6028, message: "The order would exceed the exchange margin limit." },
  InvalidEventAuthority: { code: 6029, message: "Invalid event authority." },
  FlightRequired: { code: 6030, message: "Orders must be routed through Flight." },
  WithdrawalPending: {
    code: 6031,
    message:
      "The exchange releases your collateral shortly after a deposit; collect it again in a minute.",
  },
  ChildTraderUnusable: {
    code: 6032,
    message: "This trade's exchange account was set up by someone else; open it again.",
  },
  BandNotSupported: {
    code: 6033,
    message: "Leverage changes only at your price marks, so the rebalancing band must be 0.",
  },
  InvalidLimitPrice: {
    code: 6034,
    message:
      "A limit price must be below the current price for a long and above it for a short; otherwise open at the market.",
  },
  SafetyMarginTooLow: {
    code: 6035,
    message: "The safety margin must be at least 1%, to leave room for fees, funding and slippage.",
  },
  PriceUnconfirmed: {
    code: 6036,
    message:
      "The exchange's price is more than 1% from outside markets, or they have not reported lately; this step waits until they agree.",
  },
} as const;

export type ProgramErrorName = keyof typeof PROGRAM_ERRORS;

/** Curve-math validation errors are reported as `6100 + code`. */
export const CURVE_ERROR_BASE = 6100;

/** Name and message of a program error code, if known. */
export function describeProgramError(code: number): { name: string; message: string } | undefined {
  for (const [name, value] of Object.entries(PROGRAM_ERRORS)) {
    if (value.code === code) return { name, message: value.message };
  }
  if (code > CURVE_ERROR_BASE && code < CURVE_ERROR_BASE + 100) {
    return {
      name: `CurveError(${code - CURVE_ERROR_BASE})`,
      message: "The curve failed validation; check it in the curve editor.",
    };
  }
  return undefined;
}
