/**
 * `Chain` over Solana JSON-RPC. Reads use `confirmed` commitment; sends are
 * confirmed by polling signature statuses (no WebSocket needed) and then the
 * transaction is fetched to decode the step events from its inner
 * instructions.
 */

import {
  appendTransactionMessageInstructions,
  compressTransactionMessageUsingAddressLookupTables,
  createSolanaRpc,
  createTransactionMessage,
  fetchAddressesForLookupTables,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionSize,
  getTransactionSizeLimit,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type AddressesByLookupTableAddress,
  type Base64EncodedBytes,
  type Commitment,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
} from "@solana/kit";
import { PROGRAM_ID, stepEventsFromRpcTransaction, transactionFailure } from "@ramphub-perp/sdk";

import type { Chain, ChainAccount, SendResult } from "./chain.js";

export interface RpcChainOptions {
  rpcUrl: string;
  signer: KeyPairSigner;
  /** Lookup tables used to compress transactions with many accounts (D-018). */
  lookupTables?: Address[];
  /** Program whose step events are decoded from sent transactions. */
  programId?: Address;
  commitment?: Commitment;
  /** How long to wait for a confirmation before giving up. */
  confirmTimeoutMs?: number;
  /** Delay between status polls and rebroadcasts. */
  pollIntervalMs?: number;
}

type Blockhash = Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0];

const base58Decoder = getBase58Decoder();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeBase64([data]: readonly [Base64EncodedBytes | string, string]): Uint8Array {
  return new Uint8Array(Buffer.from(data, "base64"));
}

/** Order of commitments, weakest first. */
const COMMITMENT_RANK: Record<Commitment, number> = { processed: 0, confirmed: 1, finalized: 2 };

export class RpcChain implements Chain {
  readonly rpc: Rpc<SolanaRpcApi>;
  private readonly commitment: Commitment;
  private readonly programId: Address;
  private lookupTables: AddressesByLookupTableAddress | null = null;

  constructor(private readonly options: RpcChainOptions) {
    this.rpc = createSolanaRpc(options.rpcUrl);
    this.commitment = options.commitment ?? "confirmed";
    this.programId = options.programId ?? PROGRAM_ID;
  }

  get payer(): Address {
    return this.options.signer.address;
  }

  async slot(): Promise<bigint> {
    return this.rpc.getSlot({ commitment: this.commitment }).send();
  }

  async programAccounts(
    programId: Address,
    discriminator: Uint8Array,
    size: number,
  ): Promise<ChainAccount[]> {
    const accounts = await this.rpc
      .getProgramAccounts(programId, {
        commitment: this.commitment,
        encoding: "base64",
        filters: [
          { dataSize: BigInt(size) },
          {
            memcmp: {
              offset: 0n,
              bytes: base58Decoder.decode(discriminator) as never,
              encoding: "base58",
            },
          },
        ],
      })
      .send();
    return accounts.map(({ pubkey, account }) => ({
      address: pubkey,
      owner: account.owner,
      lamports: account.lamports,
      data: decodeBase64(account.data),
    }));
  }

  async account(address: Address): Promise<ChainAccount | null> {
    const { value } = await this.rpc
      .getAccountInfo(address, { commitment: this.commitment, encoding: "base64" })
      .send();
    if (!value) return null;
    return {
      address,
      owner: value.owner,
      lamports: value.lamports,
      data: decodeBase64(value.data),
    };
  }

  async accountSlice(address: Address, offset: number, length: number) {
    const { value } = await this.rpc
      .getAccountInfo(address, {
        commitment: this.commitment,
        encoding: "base64",
        dataSlice: { offset, length },
      })
      .send();
    return value ? decodeBase64(value.data) : null;
  }

  private async tables(): Promise<AddressesByLookupTableAddress> {
    if (!this.lookupTables) {
      const addresses = this.options.lookupTables ?? [];
      this.lookupTables = addresses.length
        ? await fetchAddressesForLookupTables(addresses, this.rpc, {
            commitment: this.commitment,
          })
        : {};
    }
    return this.lookupTables;
  }

  /** Sign `instructions` into a transaction, compressed with the lookup tables. */
  private async build(instructions: Instruction[], blockhash: Blockhash) {
    const tables = await this.tables();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(this.options.signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) => compressTransactionMessageUsingAddressLookupTables(m, tables),
    );
    const transaction = await signTransactionMessageWithSigners(message);
    const size = getTransactionSize(transaction);
    const limit = getTransactionSizeLimit(transaction);
    if (size > limit) {
      throw new Error(
        `transaction is ${size} bytes (limit ${limit}); add an address lookup table for these accounts`,
      );
    }
    return transaction;
  }

  private async latestBlockhash(): Promise<Blockhash> {
    const { value } = await this.rpc.getLatestBlockhash({ commitment: this.commitment }).send();
    return value;
  }

  async simulate(instructions: Instruction[]): Promise<SendResult> {
    let transaction;
    try {
      transaction = await this.build(instructions, await this.latestBlockhash());
    } catch (error) {
      return { ok: false, code: null, message: (error as Error).message, logs: [] };
    }
    const { value } = await this.rpc
      .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
        commitment: this.commitment,
        encoding: "base64",
        replaceRecentBlockhash: true,
        sigVerify: false,
        innerInstructions: true,
      })
      .send();
    const logs = value.logs ?? [];
    if (value.err) return this.failure(value.err, logs);
    return {
      ok: true,
      signature: getSignatureFromTransaction(transaction),
      events: stepEventsFromRpcTransaction(
        { accountKeys: [], innerInstructions: value.innerInstructions as never },
        this.programId,
      ),
      logs,
      ...(value.unitsConsumed === undefined ? {} : { unitsConsumed: value.unitsConsumed }),
    };
  }

  async send(instructions: Instruction[]): Promise<SendResult> {
    const blockhash = await this.latestBlockhash();
    let transaction;
    try {
      transaction = await this.build(instructions, blockhash);
    } catch (error) {
      return { ok: false, code: null, message: (error as Error).message, logs: [] };
    }
    const wire = getBase64EncodedWireTransaction(transaction);
    const signature = getSignatureFromTransaction(transaction);
    const broadcast = () =>
      this.rpc
        .sendTransaction(wire, { encoding: "base64", skipPreflight: true, maxRetries: 0n })
        .send();
    await broadcast();

    const deadline = Date.now() + (this.options.confirmTimeoutMs ?? 60_000);
    const interval = this.options.pollIntervalMs ?? 500;
    let polls = 0;
    for (;;) {
      await sleep(interval);
      const { value } = await this.rpc.getSignatureStatuses([signature]).send();
      const status = value[0];
      if (status?.err) return this.fetchResult(signature);
      if (
        status?.confirmationStatus &&
        COMMITMENT_RANK[status.confirmationStatus] >= COMMITMENT_RANK[this.commitment]
      ) {
        return this.fetchResult(signature);
      }
      const height = await this.rpc.getBlockHeight({ commitment: this.commitment }).send();
      if (height > blockhash.lastValidBlockHeight || Date.now() > deadline) {
        return {
          ok: false,
          code: null,
          message: `transaction ${signature} was not confirmed before its blockhash expired`,
          logs: [],
        };
      }
      // Rebroadcast every few polls: RPC nodes drop transactions under load.
      if (++polls % 4 === 0) await broadcast().catch(() => undefined);
    }
  }

  private failure(err: unknown, logs: readonly string[]): SendResult {
    const failure = transactionFailure(err, logs, this.programId);
    return {
      ok: false,
      code: failure.fromProgram ? failure.code : null,
      message: failure.message,
      logs: [...logs],
    };
  }

  /** The confirmed transaction's outcome and step events. */
  private async fetchResult(signature: Signature): Promise<SendResult> {
    // The transaction can lag its status briefly on some RPC nodes.
    for (let attempt = 0; attempt < 10; attempt++) {
      const tx = await this.rpc
        .getTransaction(signature, {
          commitment: this.commitment === "processed" ? "confirmed" : this.commitment,
          encoding: "json",
          maxSupportedTransactionVersion: 0,
        })
        .send();
      if (tx?.meta) {
        const logs = tx.meta.logMessages ?? [];
        if (tx.meta.err) return this.failure(tx.meta.err, logs);
        return {
          ok: true,
          signature,
          events: stepEventsFromRpcTransaction(
            {
              accountKeys: tx.transaction.message.accountKeys,
              loadedAddresses: tx.meta.loadedAddresses ?? null,
              innerInstructions: tx.meta.innerInstructions ?? null,
            },
            this.programId,
          ),
          logs: [...logs],
          ...(tx.meta.computeUnitsConsumed === undefined
            ? {}
            : { unitsConsumed: tx.meta.computeUnitsConsumed }),
        };
      }
      await sleep(500);
    }
    return { ok: true, signature, events: [], logs: [] };
  }
}
