/**
 * Signers for a wallet that can only sign serialized transactions (a Privy
 * embedded wallet, D-055). The app keeps its own simulate, send and confirm
 * path (`send.ts`); the wallet only adds its signature.
 */

import {
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  type Address,
  type Rpc,
  type SignatureBytes,
  type SignatureDictionary,
  type SolanaRpcApi,
  type Transaction,
  type TransactionPartialSigner,
  type TransactionSendingSigner,
} from "@solana/kit";

/** Signs one wire transaction and returns it signed. */
export type SignWire = (wire: Uint8Array) => Promise<Uint8Array>;

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The wallet's signature on `transaction`. Refuses a wallet that changed the
 * message: what it signed must be what the app simulated and showed.
 */
async function signatureOf(
  owner: Address,
  sign: SignWire,
  transaction: Transaction,
): Promise<{ signature: SignatureBytes; signed: Transaction }> {
  const wire = getTransactionEncoder().encode(transaction) as Uint8Array;
  const signed = getTransactionDecoder().decode(await sign(wire));
  if (!sameBytes(signed.messageBytes, transaction.messageBytes)) {
    throw new Error("The wallet changed the transaction before signing it.");
  }
  const signature = signed.signatures[owner];
  if (!signature) throw new Error("The wallet didn't sign the transaction.");
  return { signature, signed };
}

/** Adds the wallet's signature; someone else sends (Phoenix's onboarding API). */
export function partialSigner(owner: Address, sign: SignWire): TransactionPartialSigner {
  return {
    address: owner,
    async signTransactions(transactions) {
      const out: SignatureDictionary[] = [];
      for (const transaction of transactions) {
        const { signature } = await signatureOf(owner, sign, transaction);
        out.push({ [owner]: signature } as SignatureDictionary);
      }
      return out;
    },
  };
}

/**
 * Signs with the wallet and sends through the app's RPC. Preflight is skipped
 * because `sendWithWallet` has just simulated the same message.
 */
export function sendingSigner(
  owner: Address,
  sign: SignWire,
  rpc: Rpc<SolanaRpcApi>,
): TransactionSendingSigner {
  return {
    address: owner,
    async signAndSendTransactions(transactions) {
      const out: SignatureBytes[] = [];
      for (const transaction of transactions) {
        const { signed } = await signatureOf(owner, sign, transaction);
        const signature = await rpc
          .sendTransaction(getBase64EncodedWireTransaction(signed), {
            encoding: "base64",
            skipPreflight: true,
            preflightCommitment: "confirmed",
          })
          .send();
        out.push(getBase58Encoder().encode(signature) as SignatureBytes);
      }
      return out;
    },
  };
}
