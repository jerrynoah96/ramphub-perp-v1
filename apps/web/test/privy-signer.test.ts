import {
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithinSizeLimit,
  compileTransaction,
  createTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase58Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  verifySignature,
  type Blockhash,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { describe, expect, it } from "vitest";

import { partialSigner, sendingSigner, type SignWire } from "@/lib/privy-signer";

const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

async function wallet() {
  const keys = await generateKeyPair();
  const owner = await getAddressFromPublicKey(keys.publicKey);
  const sign: SignWire = async (wire) => {
    const signed = await signTransaction([keys], getTransactionDecoder().decode(wire));
    return getTransactionEncoder().encode(signed) as Uint8Array;
  };
  return { keys, owner, sign };
}

function transactionFor(owner: ReturnType<typeof address>, memo = "hello") {
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(owner, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
            lastValidBlockHeight: 100n,
          },
          m,
        ),
      (m) =>
        appendTransactionMessageInstructions(
          [{ programAddress: MEMO, data: new TextEncoder().encode(memo) }],
          m,
        ),
    ),
  );
  assertIsTransactionWithinSizeLimit(transaction);
  return transaction;
}

describe("privy signers", () => {
  it("returns the wallet's valid signature on the same message", async () => {
    const { keys, owner, sign } = await wallet();
    const transaction = transactionFor(owner);
    const [dictionary] = await partialSigner(owner, sign).signTransactions([transaction]);
    const signature = dictionary![owner]!;
    expect(await verifySignature(keys.publicKey, signature, transaction.messageBytes)).toBe(true);
  });

  it("refuses a wallet that changes the message", async () => {
    const { owner, sign } = await wallet();
    const swap: SignWire = async () =>
      sign(getTransactionEncoder().encode(transactionFor(owner, "other")) as Uint8Array);
    await expect(
      partialSigner(owner, swap).signTransactions([transactionFor(owner)]),
    ).rejects.toThrow(/changed the transaction/);
  });

  it("refuses a wallet that doesn't sign", async () => {
    const { owner } = await wallet();
    const unsigned: SignWire = async (wire) => wire;
    await expect(
      partialSigner(owner, unsigned).signTransactions([transactionFor(owner)]),
    ).rejects.toThrow(/didn't sign/);
  });

  it("sends the signed transaction through the app's RPC", async () => {
    const { owner, sign } = await wallet();
    const sent: { wire: string; config: unknown }[] = [];
    const rpc = {
      sendTransaction: (wire: string, config: unknown) => ({
        send: async () => {
          sent.push({ wire, config });
          const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
          return getBase58Decoder().decode(tx.signatures[owner]!);
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;
    const [signature] = await sendingSigner(owner, sign, rpc).signAndSendTransactions([
      transactionFor(owner),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.config).toMatchObject({ encoding: "base64", skipPreflight: true });
    expect(signature).toHaveLength(64);
  });
});
