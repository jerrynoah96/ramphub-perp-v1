/**
 * Which policies to rebalance this tick, and in what order. Pure: every
 * input is passed in, so the decision logic is tested without a cluster.
 */

import type { Address } from "@solana/kit";
import { previewStep, type MarketView, type Policy, type StepPreview } from "@ramphub-perp/sdk";

/** Rent-exempt minimum of the zero-data tip vault; tips never dip below it. */
export const TIP_VAULT_RENT_MINIMUM = 890_880n;

export interface PlannerOptions {
  /** Skip resizes whose tip is below this (the network fee is 5,000). */
  minTipLamports: bigint;
  /**
   * State-only updates pay no tip. `pullback` records them only for policies
   * with a pullback cap, where a missed peak weakens the protection.
   */
  stateUpdates: "all" | "pullback" | "none";
  /** Record native floor and take-profit fills (no tip) so owners see them. */
  recordFloorHits: boolean;
  maxPerTick: number;
}

export const DEFAULT_PLANNER_OPTIONS: PlannerOptions = {
  minTipLamports: 5_000n,
  stateUpdates: "pullback",
  recordFloorHits: true,
  maxPerTick: 20,
};

export interface PolicyEntry {
  address: Address;
  policy: Policy;
}

export interface Candidate extends PolicyEntry {
  preview: StepPreview;
  /** Lamports the caller should receive. */
  expectedTip: bigint;
  /** Lower runs first. */
  priority: number;
}

export interface Skip {
  address: Address;
  reason: string;
}

export interface PlanInput {
  policies: PolicyEntry[];
  views: Map<Address, MarketView>;
  /** Tip vault balances by policy address (only needed for resizes). */
  tipVaultBalances?: Map<Address, bigint>;
  /** Venue positions by policy address; the recorded size is used if missing. */
  positions?: Map<Address, bigint>;
  slot: bigint;
  maxPriceAgeSlots: bigint;
  options?: PlannerOptions;
}

/** What `pay_tip` pays: the tip, capped at what the vault holds above rent. */
export function expectedTip(policy: Policy, vaultBalance: bigint | undefined): bigint {
  if (vaultBalance === undefined) return policy.tipLamports;
  const available =
    vaultBalance > TIP_VAULT_RENT_MINIMUM ? vaultBalance - TIP_VAULT_RENT_MINIMUM : 0n;
  return policy.tipLamports < available ? policy.tipLamports : available;
}

export function planTick(input: PlanInput): { due: Candidate[]; skipped: Skip[] } {
  const options = input.options ?? DEFAULT_PLANNER_OPTIONS;
  const due: Candidate[] = [];
  const skipped: Skip[] = [];
  for (const { address, policy } of input.policies) {
    const view = input.views.get(policy.market);
    if (!view) {
      skipped.push({ address, reason: "no market price" });
      continue;
    }
    const position = input.positions?.get(address);
    const preview = previewStep(policy, {
      market: view,
      slot: input.slot,
      maxPriceAgeSlots: input.maxPriceAgeSlots,
      ...(position === undefined ? {} : { positionBaseLots: position }),
    });
    const candidate = (priority: number, tip: bigint) =>
      due.push({ address, policy, preview, expectedTip: tip, priority });
    switch (preview.kind) {
      case "resize": {
        const tip = expectedTip(policy, input.tipVaultBalances?.get(address));
        if (tip < options.minTipLamports) {
          skipped.push({ address, reason: `tip ${tip} below minimum` });
          break;
        }
        // Risk-reducing steps first.
        candidate(preview.targetLots < preview.currentLots ? 1 : 2, tip);
        break;
      }
      case "floorHit":
        if (options.recordFloorHits) candidate(0, 0n);
        else skipped.push({ address, reason: "floor hit recording disabled" });
        break;
      case "limitReached": {
        // Opening a limit entry is a resize like any other.
        const tip = expectedTip(policy, input.tipVaultBalances?.get(address));
        if (tip < options.minTipLamports) {
          skipped.push({ address, reason: `tip ${tip} below minimum` });
          break;
        }
        candidate(2, tip);
        break;
      }
      case "pastTrigger":
        // Past the stop or the take-profit with the position open: closing
        // it protects the owner, so the minimum tip does not apply.
        candidate(0, expectedTip(policy, input.tipVaultBalances?.get(address)));
        break;
      case "stateUpdate": {
        const wanted =
          options.stateUpdates === "all" ||
          (options.stateUpdates === "pullback" && policy.pullbackEnabled);
        if (wanted) candidate(3, 0n);
        else skipped.push({ address, reason: "state-only update not wanted" });
        break;
      }
      default:
        skipped.push({ address, reason: preview.kind });
    }
  }
  due.sort((a, b) => a.priority - b.priority);
  return { due: due.slice(0, options.maxPerTick), skipped };
}
