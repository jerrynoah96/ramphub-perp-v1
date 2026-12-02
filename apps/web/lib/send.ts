/**
 * Sending with the connected wallet: simulate first (so a doomed
 * transaction is never put in front of the wallet), let the wallet sign and
 * send, confirm by polling, then read the step events back. Failures come
 * back as plain sentences.
 */

import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  fetchAddressesForLookupTables,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signAndSendTransactionMessageWithSigners,
  type Address,
  type AddressesByLookupTableAddress,
  type Instruction,
  type Signature,
  type TransactionSendingSigner,
} from "@solana/kit";
import {
  PROGRAM_ERRORS,
  stepEventsFromRpcTransaction,
  transactionFailure,
  type StepEvent,
} from "@ramphub-perp/sdk";

import { config } from "./config";
import { localDeployment } from "./markets";
import { getRpc } from "./rpc";

export type Stage = "checking" | "signing" | "confirming";

export class TxError extends Error {
  constructor(
    message: string,
    readonly kind: "rejected" | "simulation" | "failed" | "expired",
    readonly logs: readonly string[] = [],
  ) {
    super(message);
  }
}

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

/** A sentence for a failed transaction or simulation. */
export function explainFailure(err: unknown, logs: readonly string[]): string {
  if (err === "InsufficientFundsForFee" || err === "AccountNotFound") {
    return "Your wallet needs a little SOL to pay the network fee.";
  }
  if (err === "BlockhashNotFound") return "The network was busy. Try again.";
  const failure = transactionFailure(err, logs, config.programId);
  if (failure.fromProgram && failure.code !== null) {
    const known = Object.values(PROGRAM_ERRORS).find((e) => e.code === failure.code);
    if (known) return known.message;
    if (failure.code >= 6100)
      return "The curve didn't pass the safety check. Open the curve editor to see why.";
  }
  if (failure.program === TOKEN_PROGRAM && /insufficient funds|0x1\b/i.test(failure.message)) {
    return "Not enough USDC in your wallet for this amount.";
  }
  if (failure.program === PHOENIX_PROGRAM) {
    return "Phoenix rejected the order. The market may be moving fast; try again in a moment.";
  }
  if (logs.some((l) => /insufficient lamports/i.test(l))) {
    return "Your wallet needs more SOL for fees and the crank tip deposit.";
  }
  return `The transaction failed: ${failure.message}`;
}

export function isRejection(error: unknown): boolean {
  const text = String((error as { message?: string })?.message ?? error);
  const code = (error as { code?: number })?.code;
  return code === 4001 || /reject|denied|cancel|exited/i.test(text);
}

let tables: Promise<AddressesByLookupTableAddress> | null = null;
/** The configured table on mainnet; the local deployment's on localnet. */
async function lookupTableAddress(): Promise<Address | null> {
  if (config.lookupTable) return config.lookupTable;
  if (config.cluster !== "localnet") return null;
  const table = (await localDeployment()).lookupTable;
  return table ? address(table) : null;
}

function lookupTables(): Promise<AddressesByLookupTableAddress> {
  tables ??= lookupTableAddress().then((table) =>
    table ? fetchAddressesForLookupTables([table], getRpc()) : {},
  );
  return tables;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Sent {
  signature: Signature;
  events: StepEvent[];
}

export async function sendWithWallet(
  signer: TransactionSendingSigner,
  instructions: Instruction[],
  onStage: (stage: Stage) => void = () => undefined,
): Promise<Sent> {
  const rpc = getRpc();
  onStage("checking");
  const [{ value: blockhash }, addressTables] = await Promise.all([
    rpc.getLatestBlockhash({ commitment: "confirmed" }).send(),
    lookupTables(),
  ]);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, addressTables),
  );

  const simulation = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(compileTransaction(message)), {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    })
    .send();
  if (simulation.value.err) {
    const logs = simulation.value.logs ?? [];
    throw new TxError(explainFailure(simulation.value.err, logs), "simulation", logs);
  }

  onStage("signing");
  let signatureBytes;
  try {
    signatureBytes = await signAndSendTransactionMessageWithSigners(message);
  } catch (error) {
    if (isRejection(error)) throw new TxError("Cancelled in your wallet.", "rejected");
    throw new TxError(`Your wallet couldn't send it: ${(error as Error).message}`, "failed");
  }
  const signature = getBase58Decoder().decode(signatureBytes) as Signature;

  onStage("confirming");
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (
      status?.err ||
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      break;
    }
    const height = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
    if (height > blockhash.lastValidBlockHeight || Date.now() > deadline) {
      throw new TxError(
        "The network didn't confirm it in time. Nothing changed; try again.",
        "expired",
      );
    }
    await sleep(500);
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    const tx = await rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      })
      .send();
    if (tx?.meta) {
      const logs = tx.meta.logMessages ?? [];
      if (tx.meta.err) throw new TxError(explainFailure(tx.meta.err, logs), "failed", logs);
      return {
        signature,
        events: stepEventsFromRpcTransaction(
          {
            accountKeys: tx.transaction.message.accountKeys,
            loadedAddresses: tx.meta.loadedAddresses ?? null,
            innerInstructions: tx.meta.innerInstructions ?? null,
          },
          config.programId,
        ),
      };
    }
    await sleep(500);
  }
  return { signature, events: [] };
}
