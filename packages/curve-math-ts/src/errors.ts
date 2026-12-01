/**
 * Validation errors. Names and codes match `crates/curve-math/src/error.rs`.
 */

export type MultiplierRole =
  { kind: "start" } | { kind: "checkpoint"; index: number } | { kind: "pullback" };

export type ZoneKind =
  { kind: "down"; level: number } | { kind: "start" } | { kind: "up"; level: number };

export interface ZoneViolation {
  zoneIndex: number;
  zoneKind: ZoneKind;
  multiplier: number;
  low: bigint;
  high: bigint;
  /** Most favourable price used for sizing (`0n` for an unbounded zone). */
  sizingPrice: bigint;
  adverseBoundary: bigint;
  /** Liquidation price at the sizing price (`0n` for an unbounded zone). */
  liquidationPrice: bigint;
  /** Worst allowed liquidation price (`0n` for an unbounded zone). */
  requiredBound: bigint;
  /** Highest multiplier (0.1x steps) that passes for this zone, `0` if none. */
  suggestedMultiplier: number;
}

export type CurveError =
  | { name: "InvalidEntryPrice"; code: 1 }
  | { name: "InvalidMultiplier"; code: 2; role: MultiplierRole }
  | { name: "MultiplierAboveMarketMax"; code: 3; role: MultiplierRole; max: number }
  | { name: "TooManyCheckpoints"; code: 4 }
  | { name: "InvalidCheckpointPrice"; code: 5; index: number }
  | { name: "CheckpointAtEntry"; code: 6; index: number }
  | { name: "CheckpointBeyondStop"; code: 7; index: number }
  | { name: "CheckpointBeyondTakeProfit"; code: 8; index: number }
  | { name: "DuplicateCheckpoint"; code: 9 }
  | { name: "StopOnWrongSide"; code: 10 }
  | { name: "TakeProfitOnWrongSide"; code: 11 }
  | { name: "BufferTooLarge"; code: 12 }
  | { name: "BandTooLarge"; code: 13 }
  | { name: "SafetyMarginTooLarge"; code: 14 }
  | { name: "InvalidPullbackTrigger"; code: 15 }
  | { name: "PullbackNeedsUpCheckpoint"; code: 16 }
  | { name: "InvalidMarketRisk"; code: 17 }
  | { name: "ArithmeticOverflow"; code: 18 }
  | { name: "UnsafeZone"; code: 19; violation: ZoneViolation };

export type Result<T> = { ok: true; value: T } | { ok: false; error: CurveError };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T>(error: CurveError): Result<T> => ({ ok: false, error });
