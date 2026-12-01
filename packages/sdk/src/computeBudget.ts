/** Compute budget instructions (the runtime's `ComputeBudget` program). */

import { address, type Instruction } from "@solana/kit";

export const COMPUTE_BUDGET_PROGRAM_ID = address("ComputeBudget111111111111111111111111111111");

/** Solana's per-transaction compute ceiling. */
export const MAX_COMPUTE_UNITS = 1_400_000;

/** `SetComputeUnitLimit`. */
export function computeUnitLimit(units: number): Instruction {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data };
}

/** `SetComputeUnitPrice` (priority fee per compute unit, in micro-lamports). */
export function computeUnitPrice(microLamports: bigint): Instruction {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data };
}
