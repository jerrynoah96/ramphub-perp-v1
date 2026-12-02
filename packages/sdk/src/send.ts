/**
 * Sending signed transactions over JSON-RPC and waiting for them by polling
 * signature statuses, so no WebSocket endpoint is needed. Used by the crank
 * and the local tooling; wallets in the frontend send for themselves.
 */

import {
  addSignersToTransactionMessage,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type AddressesByLookupTableAddress,
  type Commitment,
  type Instruction,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
  type Transaction,
  type TransactionSigner,
  type TransactionWithBlockhashLifetime,
} from "@solana/kit";

import { transactionFailure } from "./errors";

export interface ConfirmOptions {
  commitment?: Commitment;
  /** Compress with these address lookup tables (Phoenix transactions need one). */
  lookupTables?: AddressesByLookupTableAddress;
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

export class TransactionFailed extends Error {
  constructor(
    message: string,
    readonly logs: readonly string[],
  ) {
    super(message);
  }
}

async function signedTransaction(
  rpc: Rpc<SolanaRpcApi>,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  signers: TransactionSigner[],
  lookupTables: AddressesByLookupTableAddress = {},
) {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => addSignersToTransactionMessage(signers, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, lookupTables),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(transaction);
  return transaction;
}

/**
 * Sign `instructions` with `feePayer` (and `signers`, for accounts that
 * builders only name by address), send them and wait for confirmation.
 * Throws `TransactionFailed` with the logs when the transaction fails.
 */
export async function sendInstructions(
  rpc: Rpc<SolanaRpcApi>,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  signers: TransactionSigner[] = [],
  options: ConfirmOptions = {},
): Promise<Signature> {
  const transaction = await signedTransaction(
    rpc,
    feePayer,
    instructions,
    signers,
    options.lookupTables,
  );
  const result = await sendAndConfirm(rpc, transaction, options);
  if (result.status === "confirmed") return result.signature;
  if (result.status === "expired") {
    throw new TransactionFailed(`transaction ${result.signature} expired`, []);
  }
  const tx = await rpc
    .getTransaction(result.signature, {
      commitment: "confirmed",
      encoding: "json",
      maxSupportedTransactionVersion: 0,
    })
    .send();
  const logs = tx?.meta?.logMessages ?? [];
  throw new TransactionFailed(transactionFailure(result.err, logs).message, logs);
}

export interface Simulation {
  ok: boolean;
  message: string;
  logs: readonly string[];
  unitsConsumed: bigint | null;
}

/** Simulate what `sendInstructions` would send, without sending it. */
export async function simulateInstructions(
  rpc: Rpc<SolanaRpcApi>,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  signers: TransactionSigner[] = [],
  lookupTables: AddressesByLookupTableAddress = {},
): Promise<Simulation> {
  const transaction = await signedTransaction(rpc, feePayer, instructions, signers, lookupTables);
  const { value } = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
      commitment: "confirmed",
      encoding: "base64",
      sigVerify: true,
    })
    .send();
  const logs = value.logs ?? [];
  return {
    ok: value.err === null,
    message: value.err === null ? "ok" : transactionFailure(value.err, logs).message,
    logs,
    unitsConsumed: value.unitsConsumed ?? null,
  };
}
