/** One sync pass: refresh every policy, then read new transactions of each. */

import type { Address, Rpc, Signature, SolanaRpcApi } from "@solana/kit";
import { PROGRAM_ID, fetchPolicies, fetchPolicyHistory } from "@ramphub-perp/sdk";

import type { Store } from "./db.js";

export interface SyncReport {
  slot: bigint;
  policies: number;
  newSteps: number;
  /** Policies whose history couldn't be read this pass (retried next pass). */
  failed: { policy: Address; message: string }[];
}

export class Indexer {
  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly store: Store,
    private readonly programId: Address = PROGRAM_ID,
  ) {}

  /**
   * New steps of `policy` since its cursor. An RPC that no longer knows the
   * cursor's transaction (pruned history, a reset local ledger) rejects the
   * read, so it is retried once from the start; stored steps are not
   * duplicated.
   */
  private async syncHistory(policy: Address): Promise<number> {
    const cursor = this.store.cursor(policy);
    if (!cursor) return this.readHistory(policy, undefined);
    try {
      return await this.readHistory(policy, cursor);
    } catch {
      return this.readHistory(policy, undefined);
    }
  }

  /** Every step newer than `until`, paging back. */
  private async readHistory(policy: Address, until: Signature | undefined): Promise<number> {
    let before: Awaited<ReturnType<typeof fetchPolicyHistory>>["oldest"] = null;
    let newest = null;
    let added = 0;
    let complete = true;
    for (;;) {
      const page = await fetchPolicyHistory(this.rpc, policy, {
        programId: this.programId,
        ...(until ? { until } : {}),
        ...(before ? { before } : {}),
      });
      newest ??= page.newest;
      complete &&= page.complete;
      added += this.store.insertSteps(page.steps);
      if (!page.more || !page.oldest) break;
      before = page.oldest;
    }
    // A transaction the node listed but did not serve yet is read on the next
    // sync: the cursor stays put until every one has been read.
    if (newest && complete) this.store.setCursor(policy, newest);
    return added;
  }

  async sync(): Promise<SyncReport> {
    const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send();
    const policies = await fetchPolicies(this.rpc, { programId: this.programId });
    let newSteps = 0;
    const failed: SyncReport["failed"] = [];
    // One policy's history failing must not hold back the others.
    for (const entry of policies) {
      this.store.upsertPolicy(entry);
      try {
        newSteps += await this.syncHistory(entry.address);
      } catch (error) {
        failed.push({ policy: entry.address, message: (error as Error).message });
      }
    }
    if (policies.length > 0 && failed.length === policies.length) {
      throw new Error(`no policy history could be read: ${failed[0]!.message}`);
    }
    this.store.setMeta("lastSyncSlot", slot.toString());
    this.store.setMeta("lastSyncAt", new Date().toISOString());
    return { slot, policies: policies.length, newSteps, failed };
  }
}
