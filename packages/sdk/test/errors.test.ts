import { describe, expect, it } from "vitest";

import { PROGRAM_ERRORS, PROGRAM_ID, customErrorCode, transactionFailure } from "../src/index.js";

const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";

describe("transaction failures", () => {
  it("reads custom codes given as numbers or bigints", () => {
    expect(customErrorCode({ InstructionError: [1, { Custom: 6010 }] })).toBe(6010);
    expect(customErrorCode({ InstructionError: [1, { Custom: 6010n }] })).toBe(6010);
    expect(customErrorCode({ InstructionError: [0, "InvalidAccountData"] })).toBeNull();
    expect(customErrorCode("BlockhashNotFound")).toBeNull();
    expect(customErrorCode(null)).toBeNull();
  });

  it("names the program's own errors", () => {
    const code = PROGRAM_ERRORS.NothingToDo.code;
    const failure = transactionFailure({ InstructionError: [1, { Custom: code }] }, [
      `Program ${PROGRAM_ID} invoke [1]`,
      `Program ${PROGRAM_ID} failed: custom program error: 0x${code.toString(16)}`,
    ]);
    expect(failure).toMatchObject({ code, fromProgram: true, program: PROGRAM_ID });
    expect(failure.message).toMatch(/^NothingToDo: /);
  });

  it("attributes a code raised inside a CPI to the program that raised it", () => {
    const failure = transactionFailure({ InstructionError: [1, { Custom: 6010 }] }, [
      `Program ${PROGRAM_ID} invoke [1]`,
      `Program ${PHOENIX} invoke [2]`,
      `Program ${PHOENIX} failed: custom program error: 0x177a`,
      `Program ${PROGRAM_ID} failed: custom program error: 0x177a`,
    ]);
    expect(failure).toMatchObject({ code: 6010, fromProgram: false, program: PHOENIX });
    expect(failure.message).toBe(`${PHOENIX} failed: custom program error: 0x177a`);
  });

  it("falls back to the error itself without logs", () => {
    expect(transactionFailure("BlockhashNotFound", []).message).toBe("BlockhashNotFound");
    expect(
      transactionFailure({ InstructionError: [0, "ComputationalBudgetExceeded"] }, []).message,
    ).toBe("ComputationalBudgetExceeded");
  });
});
