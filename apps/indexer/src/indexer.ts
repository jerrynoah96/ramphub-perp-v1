/** One sync pass: refresh every policy, then read new transactions of each. */

import type { Address, Rpc, SolanaRpcApi } from "@solana/kit";
import { PROGRAM_ID, fetchPolicies, fetchPolicyHistory } from "@ramphub-perp/sdk";

import type { Store } from "./db.js";

export interface SyncReport {
  slot: bigint;
  policies: number;
  newSteps: number;
}

export class Indexer {
  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly store: Store,
    private readonly programId: Address = PROGRAM_ID,
  ) {}

  /** New steps of `policy` since its cursor, paging back on the first read. */
  private async syncHistory(policy: Address): Promise<number> {
    const until = this.store.cursor(policy) ?? undefined;
    let before: Awaited<ReturnType<typeof fetchPolicyHistory>>["oldest"] = null;
    let newest = null;
    let added = 0;
    for (;;) {
      const page = await fetchPolicyHistory(this.rpc, policy, {
        programId: this.programId,
        ...(until ? { until } : {}),
        ...(before ? { before } : {}),
      });
      newest ??= page.newest;
      added += this.store.insertSteps(page.steps);
      if (!page.more || !page.oldest) break;
      before = page.oldest;
    }
    if (newest) this.store.setCursor(policy, newest);
    return added;
  }

  async sync(): Promise<SyncReport> {
    const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send();
    const policies = await fetchPolicies(this.rpc, { programId: this.programId });
    let newSteps = 0;
    for (const entry of policies) {
      this.store.upsertPolicy(entry);
      newSteps += await this.syncHistory(entry.address);
    }
    this.store.setMeta("lastSyncSlot", slot.toString());
    this.store.setMeta("lastSyncAt", new Date().toISOString());
    return { slot, policies: policies.length, newSteps };
  }
}
