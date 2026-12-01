/**
 * TypeScript mirror of `crates/curve-math`. The frontend and crank use it to
 * preview, validate and simulate curves exactly the way the program does; the
 * shared vectors in `test-vectors/` keep both implementations identical.
 */

export * from "./types.js";
export * from "./errors.js";
export * from "./curve.js";
export * from "./eval.js";
export * from "./rebalance.js";
export * from "./safety.js";
export * from "./sim.js";

import { newCurve, type Curve, type CurveParams } from "./curve.js";
import { err, ok, type Result } from "./errors.js";
import { validateSafety, type MarketRisk } from "./safety.js";

/** Structure, market maximum and zone safety in one call. */
export function validate(params: CurveParams, risk: MarketRisk): Result<Curve> {
  const curve = newCurve(params);
  if (!curve.ok) return curve;
  const safety = validateSafety(curve.value, risk);
  if (!safety.ok) return err(safety.error);
  return ok(curve.value);
}
