import { describe, expect, it } from "vitest";

import { newPolicyId } from "../src/index";

describe("newPolicyId", () => {
  it("draws distinct, non-zero 64-bit ids", () => {
    const ids = new Set<bigint>();
    for (let i = 0; i < 1_000; i++) {
      const id = newPolicyId();
      expect(id).toBeGreaterThan(0n);
      expect(id).toBeLessThan(1n << 64n);
      ids.add(id);
    }
    expect(ids.size).toBe(1_000);
  });

  it("is not a timestamp", () => {
    // A millisecond timestamp is below 2^41; a random id almost never is.
    const below = Array.from({ length: 100 }, newPolicyId).filter((id) => id < 1n << 41n);
    expect(below.length).toBeLessThan(2);
  });
});
