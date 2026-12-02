/**
 * Transactions for a Squads multisig to approve, instead of signing with a
 * local keypair: once the program's upgrade authority is the multisig's
 * vault, the vault itself runs `init-config`, and later `update-config` and
 * `set-onboarder` (DECISIONS.md D-039).
 *
 * The output is what Squads' Transaction Builder takes under "Import base58
 * encoded tx": the serialized legacy transaction message, without the
 * signature section, with the vault as fee payer and only signer. This is
 * the format Chainlink's CCIP generator produces for the same import
 * (smartcontractkit/ccip-solana-bs58-generator, `transaction-builder.ts`).
 * It is simulated with signature checks off before it is printed.
 */

import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  compileTransactionMessage,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { transactionFailure } from "@ramphub-perp/sdk";

export interface SquadsImport {
  /** Paste into Squads: Transaction Builder → Add instruction → Import base58 encoded tx. */
  base58: string;
  vault: Address;
  /** Every account of the message, as Squads will list it for review. */
  accounts: { address: Address; signer: boolean; writable: boolean }[];
}

/** Encode `instructions` for the vault to run (no network access). */
export function encodeForSquads(
  vault: Address,
  instructions: Instruction[],
  blockhash: { blockhash: Blockhash; lastValidBlockHeight: bigint },
): SquadsImport {
  for (const ix of instructions) {
    for (const account of ix.accounts ?? []) {
      const signer =
        account.role === AccountRole.READONLY_SIGNER ||
        account.role === AccountRole.WRITABLE_SIGNER;
      if (signer && account.address !== vault) {
        throw new Error(`${account.address} would have to sign; only the vault can`);
      }
    }
  }
  const message = pipe(
    createTransactionMessage({ version: "legacy" }),
    (m) => setTransactionMessageFeePayer(vault, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const compiled = compileTransactionMessage(message);
  const bytes = getCompiledTransactionMessageEncoder().encode(compiled);
  const { numSignerAccounts, numReadonlySignerAccounts, numReadonlyNonSignerAccounts } =
    compiled.header;
  const keys = compiled.staticAccounts;
  const accounts = keys.map((address, i) => ({
    address,
    signer: i < numSignerAccounts,
    writable:
      i < numSignerAccounts
        ? i < numSignerAccounts - numReadonlySignerAccounts
        : i < keys.length - numReadonlyNonSignerAccounts,
  }));
  return { base58: getBase58Decoder().decode(bytes), vault, accounts };
}

export interface SquadsExport extends SquadsImport {
  simulation: { ok: boolean; message: string; logs: string[] };
}

/** Encode for the vault and simulate (signatures unchecked). */
export async function exportForSquads(
  rpc: Rpc<SolanaRpcApi>,
  vault: Address,
  instructions: Instruction[],
): Promise<SquadsExport> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const encoded = encodeForSquads(vault, instructions, blockhash);
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: "legacy" }),
      (m) => setTransactionMessageFeePayer(vault, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    ),
  );
  const { value } = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
      commitment: "confirmed",
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
    })
    .send();
  const logs = value.logs ?? [];
  return {
    ...encoded,
    simulation: {
      ok: value.err === null,
      message: value.err === null ? "ok" : transactionFailure(value.err, logs).message,
      logs: logs.slice(-12),
    },
  };
}
