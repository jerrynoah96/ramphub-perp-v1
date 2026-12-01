/** Step events, recorded by the program as self-CPI inner instructions. */

import type { Address } from "@solana/kit";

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
