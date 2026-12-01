/** One crank pass: load policies and prices, plan, simulate, send. */

import { address, type Address, type Instruction } from "@solana/kit";
import {
  ACCOUNT_DISCRIMINATORS,
  POLICY_SIZE,
  PROGRAM_ERRORS,
  PROGRAM_ID,
  PolicyStatus,
  StepAction,
  decodeConfig,
  decodePolicy,
  describeProgramError,
  findAuthorityAddress,
  findConfigAddress,
  findTipVaultAddress,
  rebalanceInstruction,
} from "@ramphub-perp/sdk";

import type { Chain, SendResult } from "./chain.js";
import type { MarketSource } from "./markets.js";
import {
  DEFAULT_PLANNER_OPTIONS,
  planTick,
  type Candidate,
  type PlannerOptions,
  type PolicyEntry,
  type Skip,
} from "./planner.js";
import type { VenueBuilder } from "./venues.js";

const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");

/** `SetComputeUnitLimit`. */
export function computeUnitLimit(units: number): Instruction {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
}

/** `SetComputeUnitPrice` (priority fee per compute unit, in micro-lamports). */
export function computeUnitPrice(microLamports: bigint): Instruction {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
}

/** Solana's per-transaction compute ceiling, used for the simulation. */
export const MAX_COMPUTE_UNITS = 1_400_000;

/** Limit to send with after a simulation used `units`: 20% headroom plus a margin. */
export function sendLimit(units: bigint | undefined, fallback: number): number {
  if (units === undefined || units === 0n) return fallback;
  const padded = Math.ceil(Number(units) * 1.2) + 10_000;
  return Math.min(padded, MAX_COMPUTE_UNITS);
}

/** Errors that only mean someone else got there first or the market moved. */
const BENIGN_ERRORS = new Set<number>([
  PROGRAM_ERRORS.NothingToDo.code,
  PROGRAM_ERRORS.AlreadyResizedThisSlot.code,
  PROGRAM_ERRORS.StalePrice.code,
  PROGRAM_ERRORS.PolicyNotActive.code,
]);

export interface CrankOptions {
  programId?: Address;
  venue: VenueBuilder;
  markets: MarketSource;
  planner?: PlannerOptions;
  /** Compute limit when the simulation does not report usage. */
  computeUnits?: number;
  /** Priority fee in micro-lamports per compute unit (0 = none). */
  priorityFeeMicroLamports?: bigint;
  /** Plan and simulate, but never send. */
  dryRun?: boolean;
  log?: (entry: Record<string, unknown>) => void;
}

export interface Sent {
  policy: Address;
  signature: string;
  actions: StepAction[];
  tipPaid: bigint;
}

export interface Failure {
  policy: Address;
  code: number | null;
  message: string;
}

export interface TickReport {
  slot: bigint;
  policies: number;
  active: number;
  due: number;
  sent: Sent[];
  simulatedOnly: Address[];
  skipped: Skip[];
  failed: Failure[];
}

export class Crank {
  private readonly programId: Address;
  private readonly authorities = new Map<Address, { authority: Address; tipVault: Address }>();

  constructor(
    private readonly chain: Chain,
    private readonly options: CrankOptions,
  ) {
    this.programId = options.programId ?? PROGRAM_ID;
  }

  private log(entry: Record<string, unknown>) {
    this.options.log?.(entry);
  }

  private async pdas(policy: Address) {
    let cached = this.authorities.get(policy);
    if (!cached) {
      const [authority, tipVault] = await Promise.all([
        findAuthorityAddress(policy, this.programId),
        findTipVaultAddress(policy, this.programId),
      ]);
      cached = { authority: authority.address, tipVault: tipVault.address };
      this.authorities.set(policy, cached);
    }
    return cached;
  }

  async tick(): Promise<TickReport> {
    const configAccount = await this.chain.account(
      (await findConfigAddress(this.programId)).address,
    );
    if (!configAccount) throw new Error("program config not initialized");
    const config = decodeConfig(configAccount.data);

    const accounts = await this.chain.programAccounts(
      this.programId,
      ACCOUNT_DISCRIMINATORS.policy,
      POLICY_SIZE,
    );
    const all: PolicyEntry[] = accounts.map((a) => ({
      address: a.address,
      policy: decodePolicy(a.data),
    }));
    const active = all.filter((p) => p.policy.status === PolicyStatus.Active);
    const slot = await this.chain.slot();
    const views = await this.options.markets.views([
      ...new Set(active.map((p) => p.policy.market)),
    ]);

    // Tip vault balances (the tip each resize would actually pay) and venue
    // positions (a native floor may already have closed one).
    const balances = new Map<Address, bigint>();
    const positions = new Map<Address, bigint>();
    await Promise.all(
      active.map(async ({ address: policy, policy: decoded }) => {
        const { authority, tipVault } = await this.pdas(policy);
        const [vault, position] = await Promise.all([
          this.chain.account(tipVault),
          this.options.venue.position(decoded, authority).catch(() => null),
        ]);
        balances.set(policy, vault?.lamports ?? 0n);
        if (position !== null) positions.set(policy, position);
      }),
    );

    const { due, skipped } = planTick({
      policies: active,
      views,
      tipVaultBalances: balances,
      positions,
      slot,
      maxPriceAgeSlots: config.maxPriceAgeSlots,
      options: this.options.planner ?? DEFAULT_PLANNER_OPTIONS,
    });

    const report: TickReport = {
      slot,
      policies: all.length,
      active: active.length,
      due: due.length,
      sent: [],
      simulatedOnly: [],
      skipped,
      failed: [],
    };
    for (const candidate of due) {
      await this.execute(candidate, config, report);
    }
    this.log({
      event: "tick",
      slot: slot.toString(),
      policies: report.policies,
      active: report.active,
      due: report.due,
      sent: report.sent.length,
      failed: report.failed.length,
    });
    return report;
  }

  private async execute(
    candidate: Candidate,
    config: ReturnType<typeof decodeConfig>,
    report: TickReport,
  ) {
    const { authority, tipVault } = await this.pdas(candidate.address);
    const venue = await this.options.venue.trading(candidate.policy, authority, config);
    const rebalance = await rebalanceInstruction({
      caller: this.chain.payer,
      policy: candidate.address,
      authority,
      tipVault,
      venue,
      programId: this.programId,
    });
    const fee = this.options.priorityFeeMicroLamports ?? 0n;
    const withBudget = (units: number) => [
      computeUnitLimit(units),
      ...(fee > 0n ? [computeUnitPrice(fee)] : []),
      rebalance,
    ];
    const simulation = await this.chain.simulate(withBudget(MAX_COMPUTE_UNITS));
    if (!simulation.ok) {
      this.recordFailure(candidate, simulation, report);
      return;
    }
    if (this.options.dryRun) {
      report.simulatedOnly.push(candidate.address);
      return;
    }
    // The priority fee is paid on the limit, so send with what the step needs.
    const limit = sendLimit(simulation.unitsConsumed, this.options.computeUnits ?? 1_000_000);
    const result = await this.chain.send(withBudget(limit));
    if (!result.ok) {
      this.recordFailure(candidate, result, report);
      return;
    }
    const events = result.events.filter((e) => e.policy === candidate.address);
    const sent: Sent = {
      policy: candidate.address,
      signature: result.signature,
      actions: events.map((e) => e.action),
      tipPaid: events.reduce((sum, e) => sum + e.tipPaid, 0n),
    };
    report.sent.push(sent);
    this.log({
      event: "rebalanced",
      policy: candidate.address,
      signature: result.signature,
      actions: sent.actions.map((a) => StepAction[a]),
      tip: sent.tipPaid.toString(),
    });
  }

  private recordFailure(
    candidate: Candidate,
    result: Extract<SendResult, { ok: false }>,
    report: TickReport,
  ) {
    if (result.code !== null && BENIGN_ERRORS.has(result.code)) {
      report.skipped.push({
        address: candidate.address,
        reason: describeProgramError(result.code)?.name ?? String(result.code),
      });
      return;
    }
    const failure: Failure = {
      policy: candidate.address,
      code: result.code,
      message: (result.code !== null && describeProgramError(result.code)?.name) || result.message,
    };
    report.failed.push(failure);
    this.log({ event: "failed", ...failure, logs: result.logs.slice(-8) });
  }
}
