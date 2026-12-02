/**
 * Reading policies and their step history straight from a cluster. The
 * indexer uses this to fill its database; the frontend uses it when the
 * indexer is unreachable (slower, but needs nothing but an RPC endpoint).
 */

import {
  getBase58Decoder,
  type Address,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
} from "@solana/kit";

import { decodePolicy, type Policy, type StepEvent } from "./accounts";
import { ACCOUNT_DISCRIMINATORS, POLICY_SIZE, PROGRAM_ID } from "./constants";
import { stepEventsFromRpcTransaction } from "./events";

const base58 = getBase58Decoder();

/** Offset of `owner` in the policy account (after the discriminator). */
export const POLICY_OWNER_OFFSET = 8;

export interface PolicyAccount {
  address: Address;
  policy: Policy;
}

function decodeBase64(data: readonly [string, string]): Uint8Array {
  const binary = atob(data[0]);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Every policy of the program, or only `owner`'s. */
export async function fetchPolicies(
  rpc: Rpc<SolanaRpcApi>,
  options: { owner?: Address; programId?: Address } = {},
): Promise<PolicyAccount[]> {
  const filters = [
    { dataSize: BigInt(POLICY_SIZE) },
    {
      memcmp: {
        offset: 0n,
        bytes: base58.decode(ACCOUNT_DISCRIMINATORS.policy) as never,
        encoding: "base58" as const,
      },
    },
    ...(options.owner
      ? [
          {
            memcmp: {
              offset: BigInt(POLICY_OWNER_OFFSET),
              bytes: options.owner as never,
              encoding: "base58" as const,
            },
          },
        ]
      : []),
  ];
  const accounts = await rpc
    .getProgramAccounts(options.programId ?? PROGRAM_ID, {
      commitment: "confirmed",
      encoding: "base64",
      filters,
    })
    .send();
  return accounts.map(({ pubkey, account }) => ({
    address: pubkey,
    policy: decodePolicy(decodeBase64(account.data)),
  }));
}

/** A step event with the transaction it came from. */
export interface RecordedStep extends StepEvent {
  signature: Signature;
  /** Seconds since the epoch, when the cluster reports it. */
  blockTime: bigint | null;
}

export interface HistoryPage {
  steps: RecordedStep[];
  /** Newest signature seen (pass as `until` to fetch only newer steps). */
  newest: Signature | null;
  /** Oldest signature seen (pass as `before` to page further back). */
  oldest: Signature | null;
  /** More transactions exist before `oldest`. */
  more: boolean;
  /**
   * Every listed transaction was read. A node can list a signature before it
   * serves the transaction; when this is false, read again from the same
   * point rather than moving a cursor to `newest`.
   */
  complete: boolean;
}

/**
 * Step events of `policy`, newest transactions first, from its signature
 * history. Failed transactions are skipped; events of other policies in the
 * same transaction are ignored. With `cache`, a transaction already read is
 * not fetched again (a confirmed transaction never changes), so polling costs
 * two calls plus one per new transaction.
 */
export async function fetchPolicyHistory(
  rpc: Rpc<SolanaRpcApi>,
  policy: Address,
  options: {
    until?: Signature;
    before?: Signature;
    limit?: number;
    programId?: Address;
    cache?: Map<Signature, RecordedStep[]>;
  } = {},
): Promise<HistoryPage> {
  const limit = options.limit ?? 100;
  const signatures = await rpc
    .getSignaturesForAddress(policy, {
      commitment: "confirmed",
      limit,
      ...(options.until ? { until: options.until } : {}),
      ...(options.before ? { before: options.before } : {}),
    })
    .send();
  const steps: RecordedStep[] = [];
  let complete = true;
  for (const entry of signatures) {
    if (entry.err) continue;
    const cached = options.cache?.get(entry.signature);
    if (cached) {
      steps.push(...cached);
      continue;
    }
    const tx = await rpc
      .getTransaction(entry.signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      })
      .send();
    if (!tx) {
      complete = false;
      continue;
    }
    const found: RecordedStep[] = [];
    options.cache?.set(entry.signature, found);
    if (!tx.meta || tx.meta.err) continue;
    const events = stepEventsFromRpcTransaction(
      {
        accountKeys: tx.transaction.message.accountKeys,
        loadedAddresses: tx.meta.loadedAddresses ?? null,
        innerInstructions: tx.meta.innerInstructions ?? null,
      },
      options.programId ?? PROGRAM_ID,
    );
    for (const event of events) {
      if (event.policy !== policy) continue;
      found.push({
        ...event,
        signature: entry.signature,
        blockTime: tx.blockTime === null ? null : BigInt(tx.blockTime),
      });
    }
    steps.push(...found);
  }
  return {
    steps,
    complete,
    newest: signatures[0]?.signature ?? null,
    oldest: signatures.at(-1)?.signature ?? null,
    more: signatures.length === limit,
  };
}
