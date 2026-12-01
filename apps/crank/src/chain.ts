/**
 * What the crank needs from a Solana cluster. `rpcChain.ts` implements it over
 * JSON-RPC; the tests implement it over LiteSVM with the real program binary.
 */

import type { Address, Instruction } from "@solana/kit";
import type { StepEvent } from "@ramphub-perp/sdk";

export interface ChainAccount {
  address: Address;
  owner: Address;
  lamports: bigint;
  data: Uint8Array;
}

export type SendResult =
  | {
      ok: true;
      signature: string;
      events: StepEvent[];
      logs: string[];
      /** Compute units the transaction used, when the cluster reports it. */
      unitsConsumed?: bigint;
    }
  | { ok: false; code: number | null; message: string; logs: string[] };

export interface Chain {
  /** The crank's fee payer and tip recipient. */
  readonly payer: Address;
  slot(): Promise<bigint>;
  /** Accounts owned by `programId` whose data starts with `discriminator`. */
  programAccounts(
    programId: Address,
    discriminator: Uint8Array,
    size: number,
  ): Promise<ChainAccount[]>;
  account(address: Address): Promise<ChainAccount | null>;
  /** `length` bytes of an account's data from `offset`. */
  accountSlice(address: Address, offset: number, length: number): Promise<Uint8Array | null>;
  simulate(instructions: Instruction[]): Promise<SendResult>;
  send(instructions: Instruction[]): Promise<SendResult>;
}
