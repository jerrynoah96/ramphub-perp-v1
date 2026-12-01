/**
 * The close and savings report: what the protected trade returned next to a
 * normal perp opened at the same time, price, collateral and leverage, from
 * the step receipts and the prices seen while it was open.
 */

import { StepAction, type Policy, type RecordedStep } from "@ramphub-perp/sdk";

import { lotNotional, quoteToUsd, type Market } from "./market";

export interface SavingsReport {
  depositedUsd: number;
  /** Returned to the wallet so far (close plus any later collection). */
  returnedUsd: number;
  protectedPnlUsd: number;
  /** The normal perp's result, after the same opening and closing fees. */
  normalUsd: number;
  normalLiquidated: boolean;
  /** Price at which the normal perp would have been liquidated. */
  normalLiquidationPrice: bigint;
  /** Protected minus normal: positive means the curve helped. */
  differenceUsd: number;
  feesUsd: number;
  /** Funding is not reported by the simulated venue; on Phoenix it is in equity. */
  fundingKnown: boolean;
  entryPrice: bigint;
  exitPrice: bigint;
  resizes: number;
  startLeverage: number;
}

const abs = (v: bigint) => (v < 0n ? -v : v);

/**
 * Price at which a position of `lots` opened at `entry` with `equity` loses
 * its maintenance margin (D-010): long `S(1 - 1/L)/(1 - mmr)`, short
 * `S(1 + 1/L)/(1 + mmr)`, with L the opening leverage.
 */
export function liquidationPriceFor(
  side: "long" | "short",
  entry: bigint,
  leverage: number,
  market: Pick<Market, "maxLeverage" | "maintenanceFactorBps">,
): bigint {
  const l = leverage / 100;
  const mmr = market.maintenanceFactorBps / 10_000 / market.maxLeverage;
  const price =
    side === "long"
      ? (Number(entry) * (1 - 1 / l)) / (1 - mmr)
      : (Number(entry) * (1 + 1 / l)) / (1 + mmr);
  return BigInt(Math.max(0, Math.round(price)));
}

export function savingsReport(
  policy: Policy,
  steps: RecordedStep[],
  market: Market,
  /** Prices seen while the trade was open (ticks), for the liquidation check. */
  observed: bigint[] = [],
): SavingsReport | null {
  const open = steps.find((s) => s.action === StepAction.Open);
  const closing = steps.find(
    (s) =>
      s.action === StepAction.Close ||
      s.action === StepAction.FloorHit ||
      s.action === StepAction.TakeProfitHit,
  );
  if (!open || !closing) return null;
  const side = policy.side === 0 ? "long" : "short";
  const fee = (lots: bigint, price: bigint) =>
    (Number(abs(lots)) * Number(lotNotional(price, market)) * market.takerFeePpm) / 1e6;

  // Fees: every traded lot at its price, including the close (or the native
  // floor, which trades the whole position).
  let feeQuote = 0;
  let resizes = 0;
  for (const step of steps) {
    const traded = step.baseLotsAfter - step.baseLotsBefore;
    if (step.action === StepAction.Open) feeQuote += fee(step.baseLotsAfter, step.price);
    else if (traded !== 0n) {
      feeQuote += fee(traded, step.price);
      if (
        step.action !== StepAction.Close &&
        step.action !== StepAction.FloorHit &&
        step.action !== StepAction.TakeProfitHit
      ) {
        resizes++;
      }
    }
    if (step.action === StepAction.FloorHit || step.action === StepAction.TakeProfitHit) {
      // The venue had already closed it: the closing trade is the size before.
      const before = [...steps].reverse().find((s) => s.stepIndex < step.stepIndex);
      if (before) feeQuote += fee(before.baseLotsAfter, step.price);
    }
  }

  const deposited = policy.collateralDeposited;
  const returned = steps
    .filter((s) => s.action === StepAction.Close || s.action === StepAction.Withdraw)
    .reduce((sum, s) => sum + s.equity, 0n);
  const exitPrice = closing.price;
  const openLots = abs(open.baseLotsAfter);
  const openNotional = openLots * lotNotional(open.price, market);
  const startLeverage = deposited > 0n ? Number((openNotional * 100n) / deposited) : 0;
  const liquidation = liquidationPriceFor(side, open.price, startLeverage, market);
  const prices = [...observed, ...steps.map((s) => s.price)];
  const liquidated = prices.some((p) => (side === "long" ? p <= liquidation : p >= liquidation));
  const move = (exitPrice - open.price) * market.tickSize * openLots;
  const pnl = side === "long" ? move : -move;
  const normalQuote = liquidated
    ? 0
    : Number(deposited) + Number(pnl) - fee(openLots, open.price) - fee(openLots, exitPrice);
  const returnedUsd = quoteToUsd(returned);
  const normalUsd = Math.max(0, normalQuote / 1e6);
  return {
    depositedUsd: quoteToUsd(deposited),
    returnedUsd,
    protectedPnlUsd: returnedUsd - quoteToUsd(deposited),
    normalUsd,
    normalLiquidated: liquidated,
    normalLiquidationPrice: liquidation,
    differenceUsd: returnedUsd - normalUsd,
    feesUsd: feeQuote / 1e6,
    fundingKnown: market.venue === "phoenix",
    entryPrice: open.price,
    exitPrice,
    resizes,
    startLeverage,
  };
}
