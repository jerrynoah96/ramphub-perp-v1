/**
 * LiteSVM test bench: the real program binary (stub-venue build) in an
 * in-process validator, plus a `Chain` for the crank on top of it.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  lamports,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from "litesvm";
import { PROGRAM_ID, bytesEqual, stepEventsFromInnerInstructions } from "@ramphub-perp/sdk";

import { requireE2e } from "@ramphub-perp/localnet";

import type { Chain, ChainAccount, SendResult } from "../src/chain.js";

export const STUB_PROGRAM_PATH = fileURLToPath(
  new URL("../../../target/deploy-stub/ramphub_perp.so", import.meta.url),
);
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const BPF_LOADER_UPGRADEABLE = address("BPFLoaderUpgradeab1e11111111111111111111111");

export const stubProgramAvailable = () =>
  requireE2e(existsSync(STUB_PROGRAM_PATH), `${STUB_PROGRAM_PATH} is missing`);

export class Bench {
  readonly svm = new LiteSVM();

  constructor() {
    this.svm.addProgramFromFile(PROGRAM_ID, STUB_PROGRAM_PATH);
    this.svm.warpToSlot(100n);
  }

  async signer(sol = 100): Promise<KeyPairSigner> {
    const signer = await generateKeyPairSigner();
    this.svm.airdrop(signer.address, lamports(BigInt(sol) * 1_000_000_000n));
    return signer;
  }

  slot(): bigint {
    return this.svm.getClock().slot;
  }

  advance(slots = 1n) {
    this.svm.warpToSlot(this.slot() + slots);
  }

  lamports(account: Address): bigint {
    return this.svm.getBalance(account) ?? 0n;
  }

  setAccount(account: Address, owner: Address, data: Uint8Array, balance = 10_000_000_000n) {
    this.svm.setAccount({
      address: account,
      data,
      executable: false,
      lamports: lamports(balance),
      programAddress: owner,
      space: BigInt(data.length),
    });
  }

  /** Make `admin` the program's upgrade authority, as after a deployment. */
  async setUpgradeAuthority(admin: Address): Promise<Address> {
    const { getProgramDerivedAddress, getAddressEncoder } = await import("@solana/kit");
    const [programData] = await getProgramDerivedAddress({
      programAddress: BPF_LOADER_UPGRADEABLE,
      seeds: [getAddressEncoder().encode(PROGRAM_ID)],
    });
    const account = this.svm.getAccount(programData);
    if (!account.exists) throw new Error("programdata missing");
    const data = new Uint8Array(account.data);
    data[12] = 1;
    data.set(getAddressEncoder().encode(admin), 13);
    this.svm.setAccount({ ...account, data });
    return programData;
  }

  build(feePayer: Address, instructions: Instruction[], signers: KeyPairSigner[]) {
    this.svm.expireBlockhash();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: this.svm.latestBlockhash(), lastValidBlockHeight: 0n },
          m,
        ),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const compiled = compileTransaction(message);
    return signTransaction(
      signers.map((s) => s.keyPair),
      compiled,
    );
  }

  /** Send and throw with the logs on failure. */
  async send(instructions: Instruction[], signers: KeyPairSigner[]): Promise<TransactionMetadata> {
    const tx = await this.build(signers[0]!.address, instructions, signers);
    const result = this.svm.sendTransaction(tx);
    if (result instanceof FailedTransactionMetadata) {
      throw new Error(`${result.toString()}\n${result.meta().logs().join("\n")}`);
    }
    return result;
  }
}

/** Custom program error code of a failed LiteSVM transaction. */
export function customCode(failed: FailedTransactionMetadata): number | null {
  const err = failed.err() as unknown as { err?: () => unknown };
  if (typeof err?.err !== "function") return null;
  const inner = err.err() as { code?: number };
  return typeof inner?.code === "number" ? inner.code : null;
}

function result(
  tx: Transaction,
  outcome: TransactionMetadata | FailedTransactionMetadata,
): SendResult {
  if (outcome instanceof FailedTransactionMetadata) {
    return {
      ok: false,
      code: customCode(outcome),
      message: outcome.toString(),
      logs: outcome.meta().logs(),
    };
  }
  const { staticAccounts } = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const inner = outcome
    .innerInstructions()
    .flat()
    .map((ix) => ({
      programId: staticAccounts[ix.instruction().programIdIndex()]!,
      data: ix.instruction().data(),
    }));
  return {
    ok: true,
    signature: getSignatureFromTransaction(tx),
    events: stepEventsFromInnerInstructions(inner),
    logs: outcome.logs(),
    unitsConsumed: outcome.computeUnitsConsumed(),
  };
}

export class SvmChain implements Chain {
  constructor(
    private readonly bench: Bench,
    private readonly signer: KeyPairSigner,
  ) {}

  get payer(): Address {
    return this.signer.address;
  }

  async slot() {
    return this.bench.slot();
  }

  async programAccounts(programId: Address, discriminator: Uint8Array, size: number) {
    return this.bench.svm
      .getProgramAccounts(programId)
      .filter((a) => a.data.length === size && bytesEqual(a.data.subarray(0, 8), discriminator))
      .map((a): ChainAccount => ({
        address: a.address,
        owner: a.programAddress,
        lamports: a.lamports,
        data: new Uint8Array(a.data),
      }));
  }

  async account(address: Address): Promise<ChainAccount | null> {
    const a = this.bench.svm.getAccount(address);
    if (!a.exists) return null;
    return { address, owner: a.programAddress, lamports: a.lamports, data: new Uint8Array(a.data) };
  }

  async accountSlice(address: Address, offset: number, length: number) {
    const a = await this.account(address);
    return a ? a.data.slice(offset, offset + length) : null;
  }

  async simulate(instructions: Instruction[]): Promise<SendResult> {
    const tx = await this.bench.build(this.payer, instructions, [this.signer]);
    const outcome = this.bench.svm.simulateTransaction(tx);
    if (outcome instanceof FailedTransactionMetadata) return result(tx, outcome);
    return result(tx, outcome.meta());
  }

  async send(instructions: Instruction[]): Promise<SendResult> {
    const tx = await this.bench.build(this.payer, instructions, [this.signer]);
    return result(tx, this.bench.svm.sendTransaction(tx));
  }
}
