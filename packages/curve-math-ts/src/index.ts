/**
 * TypeScript mirror of `crates/curve-math`. The frontend and crank use it to
 * preview, validate and simulate curves exactly the way the program does; the
 * shared vectors in `test-vectors/` keep both implementations identical.
 */

export * from "./types";
export * from "./errors";
export * from "./curve";
export * from "./eval";
export * from "./rebalance";
export * from "./safety";
export * from "./sim";

import { newCurve, type Curve, type CurveParams } from "./curve";
import { err, ok, type Result } from "./errors";
import { validateSafety, type MarketRisk } from "./safety";

/** Structure, market maximum and zone safety in one call. */
export function validate(params: CurveParams, risk: MarketRisk): Result<Curve> {
  const curve = newCurve(params);
  if (!curve.ok) return curve;
  const safety = validateSafety(curve.value, risk);
  if (!safety.ok) return err(safety.error);
  return ok(curve.value);
}
