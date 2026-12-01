/**
 * Reading failures out of JSON-RPC results. A `TransactionError` only says
 * which top-level instruction failed and with what code; a code raised by
 * Phoenix inside a CPI looks the same as one of ours, so the logs decide
 * which program it came from.
 */

import type { Address } from "@solana/kit";

import { PROGRAM_ID, describeProgramError } from "./constants.js";

export interface TransactionFailure {
  /** `Custom(n)` code, if the failure carried one. */
  code: number | null;
  /** The innermost program that failed, from the logs. */
  program: Address | null;
  /** The code belongs to this program (not to a program it called). */
  fromProgram: boolean;
  /** A short description for logs and people. */
  message: string;
}

/** `Custom(n)` from `{ InstructionError: [index, { Custom: n }] }`. */
export function customErrorCode(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const instructionError = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(instructionError) || instructionError.length !== 2) return null;
  const inner = instructionError[1] as { Custom?: unknown } | string;
  if (!inner || typeof inner !== "object") return null;
  if (typeof inner.Custom === "number") return inner.Custom;
  if (typeof inner.Custom === "bigint") return Number(inner.Custom);
  return null;
}

const FAILED_LINE = /^Program (\w{32,44}) failed: (.*)$/;

/**
 * The first program that reported a failure: the innermost one, since a
 * failing CPI logs its own failure before its callers do.
 */
export function failingProgram(
  logs: readonly string[],
): { program: Address; reason: string } | null {
  for (const line of logs) {
    const match = FAILED_LINE.exec(line);
    if (match) return { program: match[1] as Address, reason: match[2]! };
  }
  return null;
}

function errorName(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const instructionError = (err as { InstructionError?: unknown }).InstructionError;
    if (Array.isArray(instructionError)) {
      const inner = instructionError[1];
      return typeof inner === "string"
        ? inner
        : JSON.stringify(inner, (_, v) => (typeof v === "bigint" ? Number(v) : v));
    }
    return JSON.stringify(err, (_, v) => (typeof v === "bigint" ? Number(v) : v));
  }
  return String(err);
}

export function transactionFailure(
  err: unknown,
  logs: readonly string[],
  programId: Address = PROGRAM_ID,
): TransactionFailure {
  const code = customErrorCode(err);
  const failing = failingProgram(logs);
  // Without logs, assume a custom code is ours (the top-level program).
  const fromProgram = failing ? failing.program === programId : code !== null;
  const described = fromProgram && code !== null ? describeProgramError(code) : undefined;
  return {
    code,
    program: failing?.program ?? null,
    fromProgram,
    message: described
      ? `${described.name}: ${described.message}`
      : failing
        ? `${failing.program} failed: ${failing.reason}`
        : errorName(err),
  };
}
