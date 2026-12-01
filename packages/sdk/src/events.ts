/** Step events, recorded by the program as self-CPI inner instructions. */

import { getBase58Encoder, type Address } from "@solana/kit";

import { decodeStepEvent, type StepEvent } from "./accounts.js";
import { bytesEqual } from "./codec.js";
import {
  INSTRUCTION_DISCRIMINATORS,
  PROGRAM_ID,
  STEP_EVENT_DISCRIMINATOR,
  STEP_EVENT_SIZE,
} from "./constants.js";

/** Decode one `emit_event` instruction's data, or `null` if it is not a step. */
export function decodeStepEventInstruction(data: Uint8Array): StepEvent | null {
  if (data.length !== 16 + STEP_EVENT_SIZE) return null;
  if (!bytesEqual(data.subarray(0, 8), INSTRUCTION_DISCRIMINATORS.emitEvent)) return null;
  if (!bytesEqual(data.subarray(8, 16), STEP_EVENT_DISCRIMINATOR)) return null;
  return decodeStepEvent(data.subarray(16));
}

export interface RawInnerInstruction {
  programId: Address;
  data: Uint8Array;
}

/**
 * Step events in a transaction's inner instructions. Only instructions the
 * program invoked on itself count; the program rejects `emit_event` calls not
 * signed by its event authority, so these cannot be forged.
 */
export function stepEventsFromInnerInstructions(
  inner: readonly RawInnerInstruction[],
  programId: Address = PROGRAM_ID,
): StepEvent[] {
  const events: StepEvent[] = [];
  for (const instruction of inner) {
    if (instruction.programId !== programId) continue;
    const event = decodeStepEventInstruction(instruction.data);
    if (event) events.push(event);
  }
  return events;
}

/** An inner instruction as JSON-RPC returns it (`json` or `jsonParsed` encoding). */
export interface RpcInnerInstruction {
  /** `getTransaction` with `json` encoding: index into the full account list. */
  programIdIndex?: number;
  /** `simulateTransaction` and `jsonParsed`: the program id itself. */
  programId?: string;
  /** Base58 instruction data. */
  data?: string;
}

/** The parts of a `getTransaction` or `simulateTransaction` result that carry events. */
export interface RpcTransactionEvents {
  /** Static account keys of the message, in order. */
  accountKeys: readonly string[];
  /** Addresses loaded from lookup tables (writable first, then readonly). */
  loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] } | null;
  innerInstructions?: readonly { instructions: readonly RpcInnerInstruction[] }[] | null;
}

const base58Encoder = getBase58Encoder();

/**
 * Step events of a transaction fetched over JSON-RPC. Program ids given as
 * indexes are resolved against the static keys followed by the loaded
 * writable and readonly addresses, the order the runtime uses.
 */
export function stepEventsFromRpcTransaction(
  tx: RpcTransactionEvents,
  programId: Address = PROGRAM_ID,
): StepEvent[] {
  const keys = [
    ...tx.accountKeys,
    ...(tx.loadedAddresses?.writable ?? []),
    ...(tx.loadedAddresses?.readonly ?? []),
  ];
  const inner: RawInnerInstruction[] = [];
  for (const group of tx.innerInstructions ?? []) {
    for (const ix of group.instructions) {
      const program =
        ix.programId ?? (ix.programIdIndex === undefined ? undefined : keys[ix.programIdIndex]);
      if (program === undefined || ix.data === undefined) continue;
      inner.push({
        programId: program as Address,
        data: new Uint8Array(base58Encoder.encode(ix.data)),
      });
    }
  }
  return stepEventsFromInnerInstructions(inner, programId);
}
