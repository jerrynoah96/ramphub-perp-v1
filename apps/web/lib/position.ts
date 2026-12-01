/**
 * A live position in numbers people read: money, actual leverage, the zone
 * price is in, the worst case if the stop hits from here, and pullback
 * protection in words.
 */

import {
  SIZE_SCALE,
  newCurve,
  pullbackTriggerPrice,
  zones,
  type Curve,
  type CurveParams,
  type Zone,
} from "@ramphub-perp/curve-math";
import { PolicyStatus, policyCurveParams, policyState, type Policy } from "@ramphub-perp/sdk";

import { formatLeverage } from "./format";
import { formatTicks, lotNotional, marketRisk, quoteToUsd, type Market } from "./market";
import { pathBetween, project, type ProjectionInput } from "./projection";

export interface LivePosition {
  params: CurveParams;
  curve: Curve | null;
  side: "long" | "short";
  /** Signed base lots on the venue. */
  baseLots: bigint;
  /** Quote lots. */
  equity: bigint;
  equityUsd: number;
  /** Change since the deposit, in dollars. */
  pnlUsd: number;
  notionalUsd: number;
  /** Actual leverage now, hundredths (0 when flat). */
  leverage: number;
  /** The leverage the curve targets now. */
  targetLeverage: number;
  zone: Zone | null;
  /** If price went straight to the stop from here. */
  worstCaseUsd: number | null;
  pullback: string | null;
  status: PolicyStatus;
}

export function zoneAt(curve: Curve, price: bigint): Zone | null {
  return zones(curve).find((z) => price >= z.low && price <= z.high) ?? null;
}

/** Pullback protection in one sentence (`null` when it is off). */
export function pullbackStatus(
  policy: Policy,
  market: Pick<Market, "symbol" | "tickSize" | "baseLotDecimals">,
): string | null {
  if (!policy.pullbackEnabled) return null;
  const cap = formatLeverage(policy.pullbackMultiplier);
  const long = policy.side === 0;
  if (!policy.armed) {
    return `Pullback protection switches on after your leverage steps up for the first time.`;
  }
  const trigger = pullbackTriggerPrice(
    long ? "long" : "short",
    policy.peakPrice,
    policy.pullbackTriggerKind === 1
      ? { kind: "absolute", value: policy.pullbackTriggerValue }
      : { kind: "bps", value: policy.pullbackTriggerValue },
  );
  if (policy.pullbackActive) {
    return `Leverage is capped at ${cap} until ${market.symbol} makes a new ${long ? "high above" : "low below"} ${formatTicks(policy.peakPrice, market)}.`;
  }
  return `Armed: if ${market.symbol} ${long ? "falls" : "rises"} to ${formatTicks(trigger, market)} (from its best of ${formatTicks(policy.peakPrice, market)}), leverage is capped at ${cap}.`;
}

export function livePosition(
  policy: Policy,
  market: Market,
  venue: { baseLots: bigint; equity: bigint },
): LivePosition {
  const params = policyCurveParams(policy);
  const built = newCurve(params);
  const curve = built.ok ? built.value : null;
  const mark = market.markPriceTicks;
  const lots = venue.baseLots < 0n ? -venue.baseLots : venue.baseLots;
  const notional = lots * lotNotional(mark, market);
  const equity = venue.equity;
  const leverage = equity > 0n && lots > 0n ? Number((notional * 100n) / equity) : 0;
  let worstCaseUsd: number | null = null;
  if (curve && lots > 0n && policy.status === PolicyStatus.Active) {
    const input: ProjectionInput = {
      curve,
      risk: marketRisk(market),
      feePpm: market.takerFeePpm,
      minOrderNotional: lotNotional(mark, market),
    };
    const steps = project(
      input,
      {
        price: mark,
        equity,
        // Lots to the simulator's size units at the same price.
        size: (notional * SIZE_SCALE) / mark,
        state: policyState(policy),
      },
      pathBetween(curve, mark, policy.stopPrice),
    );
    const last = steps.at(-1);
    if (last) worstCaseUsd = quoteToUsd(last.equity);
  }
  return {
    params,
    curve,
    side: policy.side === 0 ? "long" : "short",
    baseLots: venue.baseLots,
    equity,
    equityUsd: quoteToUsd(equity),
    pnlUsd: quoteToUsd(equity - policy.collateralDeposited),
    notionalUsd: quoteToUsd(notional),
    leverage,
    targetLeverage: policy.effectiveMultiplier,
    zone: curve ? zoneAt(curve, mark) : null,
    worstCaseUsd,
    pullback: pullbackStatus(policy, market),
    status: policy.status,
  };
}

/** The zone in words: "Protection zone, 7x" / "Starting zone, 10x". */
export function zoneLabel(zone: Zone | null): string {
  if (!zone) return "--";
  const kind =
    zone.kind.kind === "down" ? "Protection" : zone.kind.kind === "up" ? "Boost" : "Starting";
  return `${kind} zone, ${formatLeverage(zone.multiplier)}`;
}
