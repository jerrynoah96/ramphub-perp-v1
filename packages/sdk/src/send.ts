/**
 * Sending signed transactions over JSON-RPC and waiting for them by polling
 * signature statuses, so no WebSocket endpoint is needed. Used by the crank
 * and the local tooling; wallets in the frontend send for themselves.
 */

import {
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Commitment,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
  type Transaction,
  type TransactionWithBlockhashLifetime,
} from "@solana/kit";

export interface ConfirmOptions {
  commitment?: Commitment;
  /** Give up after this long even if the blockhash is still valid. */
  timeoutMs?: number;
  /** Delay between status polls; every fourth poll rebroadcasts. */
  pollIntervalMs?: number;
}

export type Confirmation =
  | { status: "confirmed"; signature: Signature }
  | { status: "failed"; signature: Signature; err: unknown }
  | { status: "expired"; signature: Signature };

const RANK: Record<Commitment, number> = { processed: 0, confirmed: 1, finalized: 2 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Send a signed transaction and poll until it lands, fails or expires. */
export async function sendAndConfirm(
  rpc: Rpc<SolanaRpcApi>,
  transaction: Transaction & TransactionWithBlockhashLifetime,
  options: ConfirmOptions = {},
): Promise<Confirmation> {
  const commitment = options.commitment ?? "confirmed";
  const wire = getBase64EncodedWireTransaction(transaction);
  const signature = getSignatureFromTransaction(transaction);
  const broadcast = () =>
    rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true, maxRetries: 0n }).send();
  await broadcast();

  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  const interval = options.pollIntervalMs ?? 400;
  const { lastValidBlockHeight } = transaction.lifetimeConstraint;
  for (let polls = 1; ; polls++) {
    await sleep(interval);
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (status?.err) return { status: "failed", signature, err: status.err };
    if (status?.confirmationStatus && RANK[status.confirmationStatus] >= RANK[commitment]) {
      return { status: "confirmed", signature };
    }
    const height = await rpc.getBlockHeight({ commitment }).send();
    if (height > lastValidBlockHeight || Date.now() > deadline) {
      return { status: "expired", signature };
    }
    // RPC nodes drop transactions under load; send again now and then.
    if (polls % 4 === 0) await broadcast().catch(() => undefined);
  }
}
