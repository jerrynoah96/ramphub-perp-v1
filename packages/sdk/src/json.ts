/**
 * JSON forms of policies and recorded steps, as the indexer serves them:
 * every bigint is a decimal string. The frontend reads them back with the
 * same functions, so both sides agree on one shape.
 */

import type { Address, Signature } from "@solana/kit";

import type { Policy } from "./accounts.js";
import type { RecordedStep } from "./history.js";

type Jsonify<T> = {
  [K in keyof T]: T[K] extends bigint
    ? string
    : T[K] extends bigint | null
      ? string | null
      : T[K] extends (infer U)[]
        ? Jsonify<U>[]
        : T[K];
};

export type PolicyJson = Jsonify<Policy>;
export type StepJson = Jsonify<RecordedStep>;

const BIGINT_POLICY_FIELDS = [
  "policyId",
  "entryPrice",
  "stopPrice",
  "takeProfitPrice",
  "pullbackTriggerValue",
  "peakPrice",
  "tipLamports",
  "stepCounter",
  "lastResizeSlot",
  "lastUpdateSlot",
  "createdAt",
  "collateralDeposited",
  "positionBaseLots",
  "lastEquity",
  "lastPrice",
  "tickSize",
] as const satisfies readonly (keyof Policy)[];

const BIGINT_STEP_FIELDS = [
  "stepIndex",
  "price",
  "notionalBefore",
  "notionalAfter",
  "baseLotsBefore",
  "baseLotsAfter",
  "equity",
  "slot",
  "timestamp",
  "tipPaid",
] as const satisfies readonly (keyof RecordedStep)[];

/** `JSON.stringify` replacer turning bigints into strings. */
export const bigintReplacer = (_: string, value: unknown) =>
  typeof value === "bigint" ? value.toString() : value;

export function policyToJson(policy: Policy): PolicyJson {
  return JSON.parse(JSON.stringify(policy, bigintReplacer)) as PolicyJson;
}

export function policyFromJson(json: PolicyJson): Policy {
  const policy = { ...json } as unknown as Record<string, unknown>;
  for (const field of BIGINT_POLICY_FIELDS) policy[field] = BigInt(json[field]);
  policy.checkpoints = json.checkpoints.map((c) => ({
    price: BigInt(c.price),
    multiplier: c.multiplier,
  }));
  policy.owner = json.owner as Address;
  return policy as unknown as Policy;
}

export function stepToJson(step: RecordedStep): StepJson {
  return JSON.parse(JSON.stringify(step, bigintReplacer)) as StepJson;
}

export function stepFromJson(json: StepJson): RecordedStep {
  const step = { ...json } as unknown as Record<string, unknown>;
  for (const field of BIGINT_STEP_FIELDS) step[field] = BigInt(json[field]);
  step.blockTime = json.blockTime === null ? null : BigInt(json.blockTime);
  step.signature = json.signature as Signature;
  return step as unknown as RecordedStep;
}
