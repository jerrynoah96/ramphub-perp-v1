import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  decodePolicy,
  decodeStepEvent,
  hexToBytes,
  policyFromJson,
  policyToJson,
  stepFromJson,
  stepToJson,
  type RecordedStep,
} from "../src/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const vectors: any = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../test-vectors/program-codec.json", import.meta.url)),
    "utf8",
  ),
);

describe("JSON forms", () => {
  it("round-trips a policy with bigints as strings", () => {
    const policy = decodePolicy(hexToBytes(vectors.layouts.policy.sampleHex));
    const json = policyToJson(policy);
    expect(typeof json.entryPrice).toBe("string");
    expect(typeof json.checkpoints[0]!.price).toBe("string");
    const text = JSON.stringify(json);
    expect(policyFromJson(JSON.parse(text))).toEqual(policy);
  });

  it("round-trips a recorded step", () => {
    const step: RecordedStep = {
      ...decodeStepEvent(hexToBytes(vectors.layouts.stepEvent.sampleHex)),
      signature:
        "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW" as RecordedStep["signature"],
      blockTime: 1_790_000_000n,
    };
    const json = stepToJson(step);
    expect(json.blockTime).toBe("1790000000");
    expect(stepFromJson(JSON.parse(JSON.stringify(json)))).toEqual(step);
    expect(stepFromJson({ ...json, blockTime: null }).blockTime).toBeNull();
  });
});
