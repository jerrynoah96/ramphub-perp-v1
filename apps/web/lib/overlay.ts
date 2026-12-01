/**
 * The leverage curve drawn over a price chart: one band per zone, a line at
 * every checkpoint, and the stop and take-profit. Prices are in USD.
 */

import { newCurve, zones, type CurveParams } from "@ramphub-perp/curve-math";

import { formatLeverage } from "./format";
import { ticksToUsd, type Market } from "./market";

export type OverlayLineKind = "stop" | "takeProfit" | "entry" | "protect" | "boost";

export interface OverlayLine {
  id: string;
  price: number;
  kind: OverlayLineKind;
  title: string;
}

export interface OverlayBand {
  low: number;
  high: number;
  tone: "protect" | "boost" | "start";
  label: string;
  active: boolean;
  multiplier: number;
}

export interface Overlay {
  lines: OverlayLine[];
  bands: OverlayBand[];
}

/**
 * `price` (ticks) marks the zone it falls in as active; pass the mark price
 * for a draft and the live price for an open position.
 */
export function curveOverlay(
  params: CurveParams,
  market: Pick<Market, "tickSize" | "baseLotDecimals">,
  price: bigint | null,
  options: { entry?: boolean } = {},
): Overlay {
  const curve = newCurve(params);
  const usd = (ticks: bigint) => ticksToUsd(ticks, market);
  const lines: OverlayLine[] = [
    { id: "stop", price: usd(params.stopPrice), kind: "stop", title: "Stop" },
  ];
  if (params.takeProfitPrice !== 0n) {
    lines.push({
      id: "takeProfit",
      price: usd(params.takeProfitPrice),
      kind: "takeProfit",
      title: "TP",
    });
  }
  if (options.entry) {
    lines.push({ id: "entry", price: usd(params.entryPrice), kind: "entry", title: "Entry" });
  }
  if (!curve.ok) return { lines, bands: [] };

  for (const [i, c] of curve.value.adverse.entries()) {
    lines.push({
      id: `down-${i}`,
      price: usd(c.price),
      kind: "protect",
      title: formatLeverage(c.multiplier),
    });
  }
  for (const [i, c] of curve.value.favourable.entries()) {
    lines.push({
      id: `up-${i}`,
      price: usd(c.price),
      kind: "boost",
      title: formatLeverage(c.multiplier),
    });
  }

  const bands = zones(curve.value).map((zone): OverlayBand => {
    const tone =
      zone.kind.kind === "down" ? "protect" : zone.kind.kind === "up" ? "boost" : "start";
    // The open-ended zone past the last up checkpoint (no take-profit).
    const high = zone.high >= 1n << 48n ? Infinity : usd(zone.high);
    return {
      low: usd(zone.low),
      high,
      tone,
      label: formatLeverage(zone.multiplier),
      multiplier: zone.multiplier,
      active: price !== null && price >= zone.low && (high === Infinity || price < zone.high),
    };
  });
  return { lines, bands };
}
