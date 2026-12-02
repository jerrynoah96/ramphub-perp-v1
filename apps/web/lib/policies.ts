/**
 * Policies and their history: from the indexer when it answers, otherwise
 * straight from the chain (slower, needs only the RPC endpoint).
 */

import { address, type Address, type Signature } from "@solana/kit";
import {
  PolicyStatus,
  decodePolicy,
  decodeStubTrader,
  fetchPolicies,
  fetchPolicyHistory,
  policyFromJson,
  stepFromJson,
  stubTraderAddress,
  type Policy,
  type PolicyJson,
  type RecordedStep,
  type StepJson,
  type StubTrader,
} from "@ramphub-perp/sdk";

import { config } from "./config";
import { decodeBase64, fetchJson, getRpc } from "./rpc";

export type Source = "indexer" | "chain";

export interface PolicyEntry {
  address: Address;
  policy: Policy;
}

export async function listPolicies(
  owner: Address,
): Promise<{ source: Source; items: PolicyEntry[] }> {
  if (config.indexerUrl) {
    try {
      const rows = await fetchJson<{ address: string; policy: PolicyJson }[]>(
        `${config.indexerUrl}/policies?owner=${owner}`,
        {},
        2_500,
      );
      return {
        source: "indexer",
        items: rows.map((r) => ({ address: address(r.address), policy: policyFromJson(r.policy) })),
      };
    } catch {
      // Fall through to the chain.
    }
  }
  const items = await fetchPolicies(getRpc(), { owner, programId: config.programId });
  items.sort((a, b) => Number(b.policy.createdAt - a.policy.createdAt));
  return { source: "chain", items };
}

export interface PolicyDetail extends PolicyEntry {
  steps: RecordedStep[];
  source: Source;
}

/**
 * Transactions already read, by signature: a confirmed transaction never
 * changes, so a position page polling the chain fetches only new ones.
 */
const transactions = new Map<Signature, RecordedStep[]>();

async function fromChain(policyAddress: Address): Promise<PolicyDetail | null> {
  const rpc = getRpc();
  const { value } = await rpc
    .getAccountInfo(policyAddress, { encoding: "base64", commitment: "confirmed" })
    .send();
  if (!value) return null;
  const policy = decodePolicy(decodeBase64(value.data));
  const steps: RecordedStep[] = [];
  let before: Awaited<ReturnType<typeof fetchPolicyHistory>>["oldest"] = null;
  for (let page = 0; page < 5; page++) {
    const result = await fetchPolicyHistory(rpc, policyAddress, {
      programId: config.programId,
      cache: transactions,
      ...(before ? { before } : {}),
    });
    steps.push(...result.steps);
    if (!result.more || !result.oldest) break;
    before = result.oldest;
  }
  steps.sort((a, b) => Number(a.stepIndex - b.stepIndex));
  return { address: policyAddress, policy, steps, source: "chain" };
}

export async function loadPolicy(policyAddress: Address): Promise<PolicyDetail | null> {
  if (config.indexerUrl) {
    try {
      const row = await fetchJson<{ address: string; policy: PolicyJson; steps: StepJson[] }>(
        `${config.indexerUrl}/policies/${policyAddress}`,
        {},
        2_500,
      );
      // The indexer may lag a fresh transaction; the account is authoritative.
      const chain = await getRpc()
        .getAccountInfo(policyAddress, { encoding: "base64", commitment: "confirmed" })
        .send();
      const policy = chain.value
        ? decodePolicy(decodeBase64(chain.value.data))
        : policyFromJson(row.policy);
      const steps = row.steps.map(stepFromJson);
      if (BigInt(steps.length) >= policy.stepCounter) {
        return { address: policyAddress, policy, steps, source: "indexer" };
      }
    } catch {
      // Unknown to the indexer, behind it, or the indexer is down.
    }
  }
  return fromChain(policyAddress);
}

/** The simulated venue's account for a policy (local cluster only). */
export async function loadStubTrader(authority: Address): Promise<StubTrader | null> {
  const trader = await stubTraderAddress(authority, config.programId);
  const { value } = await getRpc()
    .getAccountInfo(trader, { encoding: "base64", commitment: "confirmed" })
    .send();
  return value ? decodeStubTrader(decodeBase64(value.data)) : null;
}

/** Equity of a stub trader at `markPriceTicks`, in quote lots. */
export function stubEquity(trader: StubTrader, markPriceTicks: bigint, tickSize: bigint): bigint {
  return trader.collateral + trader.baseLots * markPriceTicks * tickSize - trader.costBasis;
}

/** Open, or a limit entry still waiting to open. */
export const isOpen = (policy: Policy) =>
  policy.status === PolicyStatus.Active || policy.status === PolicyStatus.Pending;
