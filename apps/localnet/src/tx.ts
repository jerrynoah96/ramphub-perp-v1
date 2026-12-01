/** Build, sign, send and confirm a transaction on the local validator. */

import {
  addSignersToTransactionMessage,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import { sendAndConfirm, transactionFailure } from "@ramphub-perp/sdk";

export class TransactionFailed extends Error {
  constructor(
    message: string,
    readonly logs: readonly string[],
  ) {
    super(message);
  }
}

/**
 * Send `instructions` paid by `feePayer`. Signers that SDK builders only name
 * by address go in `signers`; instructions from the SPL clients carry theirs.
 */
export async function send(
  rpc: Rpc<SolanaRpcApi>,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  signers: TransactionSigner[] = [],
): Promise<Signature> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => addSignersToTransactionMessage(signers, m),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(transaction);
  const result = await sendAndConfirm(rpc, transaction);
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
