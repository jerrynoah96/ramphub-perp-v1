import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AccountRole, address, getBase58Decoder, type Address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import {
  ACCOUNT_DISCRIMINATORS,
  CONFIG_OFFSETS,
  CONFIG_SIZE,
  INSTRUCTION_DISCRIMINATORS,
  POLICY_OFFSETS,
  POLICY_SIZE,
  MAX_POLICY_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  PROGRAM_ERRORS,
  PROGRAM_ID,
  STEP_EVENT_DISCRIMINATOR,
  STEP_EVENT_OFFSETS,
  STEP_EVENT_SIZE,
  bytesToHex,
  decodeConfig,
  decodePolicy,
  decodeStepEvent,
  decodeStepEventInstruction,
  encodeClosePolicy,
  encodePartialClose,
  encodeCreatePolicy,
  encodeInitializeConfig,
  encodeRebalance,
  encodeTopUpTips,
  encodeUpdateConfig,
  encodeUpdateCurve,
  hexToBytes,
  setOnboarderSignerInstruction,
  stepEventsFromRpcTransaction,
  type CurveSettings,
  type VenueParams,
  PolicyStatus,
  StepAction,
} from "../src/index";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const vectors: Json = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../test-vectors/program-codec.json", import.meta.url)),
    "utf8",
  ),
);

const sha8 = (preimage: string) => createHash("sha256").update(preimage).digest("hex").slice(0, 16);

const big = (v: string) => BigInt(v);

function curve(v: Json): CurveSettings {
  return {
    side: v.side,
    startMultiplier: v.startMultiplier,
    stopPrice: big(v.stopPrice),
    takeProfitPrice: big(v.takeProfitPrice),
    checkpoints: v.checkpoints.map((c: Json) => ({
      price: big(c.price),
      multiplier: c.multiplier,
    })),
    recoveryBufferBps: v.recoveryBufferBps,
    bandBps: v.bandBps,
    safetyMarginBps: v.safetyMarginBps,
    pullback: v.pullback && {
      triggerKind: v.pullback.triggerKind,
      triggerValue: big(v.pullback.triggerValue),
      multiplier: v.pullback.multiplier,
    },
  };
}

const venue = (v: Json): VenueParams => ({ ...v });

/** Normalise decoded values (bigint -> string) to compare with the JSON. */
function plain(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

describe("program identity", () => {
  it("program id", () => {
    expect(PROGRAM_ID).toBe(vectors.programId);
  });

  it("instruction discriminators match the program and sha256", () => {
    const names: Record<string, string> = {
      initializeConfig: "initialize_config",
      updateConfig: "update_config",
      setAdmin: "set_admin",
      createPolicy: "create_policy",
      rebalance: "rebalance",
      updateCurve: "update_curve",
      closePolicy: "close_policy",
      partialClose: "partial_close",
      topUpTips: "top_up_tips",
      withdrawTips: "withdraw_tips",
      emitEvent: "emit_event",
      stubInitMarket: "stub_init_market",
      stubSetPrice: "stub_set_price",
      stubSetLiquidity: "stub_set_liquidity",
      stubTrigger: "stub_trigger",
    };
    expect(Object.keys(INSTRUCTION_DISCRIMINATORS).sort()).toEqual(
      Object.keys(vectors.discriminators.instruction).sort(),
    );
    for (const [key, bytes] of Object.entries(INSTRUCTION_DISCRIMINATORS)) {
      expect(bytesToHex(bytes)).toBe(vectors.discriminators.instruction[key]);
      expect(bytesToHex(bytes)).toBe(sha8(`global:${names[key]}`));
    }
  });

  it("account and event discriminators", () => {
    const names = {
      config: "Config",
      policy: "Policy",
      stubMarket: "StubMarket",
      stubTrader: "StubTrader",
    };
    for (const [key, bytes] of Object.entries(ACCOUNT_DISCRIMINATORS)) {
      expect(bytesToHex(bytes)).toBe(vectors.discriminators.account[key]);
      expect(bytesToHex(bytes)).toBe(sha8(`account:${names[key as keyof typeof names]}`));
    }
    expect(bytesToHex(STEP_EVENT_DISCRIMINATOR)).toBe(vectors.discriminators.event.step);
  });

  it("error codes are complete and match", () => {
    const ours = Object.fromEntries(
      Object.entries(PROGRAM_ERRORS).map(([name, { code }]) => [name, code]),
    );
    expect(ours).toEqual(vectors.errors);
  });
});

describe("enums", () => {
  it("step actions and policy statuses match the program", () => {
    for (const [name, value] of Object.entries(vectors.enums.stepAction)) {
      expect(StepAction[name as keyof typeof StepAction]).toBe(value);
    }
    for (const [name, value] of Object.entries(vectors.enums.policyStatus)) {
      expect(PolicyStatus[name as keyof typeof PolicyStatus]).toBe(value);
    }
    // And nothing the program lacks.
    expect(Object.keys(vectors.enums.stepAction).length).toBe(
      Object.values(StepAction).filter((v) => typeof v === "number").length,
    );
  });
});

describe("limits", () => {
  it("slippage caps match the program", () => {
    expect(MAX_SLIPPAGE_BPS).toBe(vectors.limits.maxSlippageBps);
    expect(MAX_POLICY_SLIPPAGE_BPS).toBe(vectors.limits.maxPolicySlippageBps);
  });
});

describe("account layouts", () => {
  it("offsets and sizes match the Rust structs", () => {
    expect(POLICY_SIZE).toBe(vectors.layouts.policy.size);
    expect(CONFIG_SIZE).toBe(vectors.layouts.config.size);
    expect(STEP_EVENT_SIZE).toBe(vectors.layouts.stepEvent.size);
    expect(POLICY_OFFSETS).toEqual(vectors.layouts.policy.offsets);
    expect(CONFIG_OFFSETS).toEqual(vectors.layouts.config.offsets);
    expect(STEP_EVENT_OFFSETS).toEqual(vectors.layouts.stepEvent.offsets);
  });

  it("decodes the sample policy", () => {
    const policy = decodePolicy(hexToBytes(vectors.layouts.policy.sampleHex));
    expect(plain(policy)).toEqual(vectors.layouts.policy.sample);
  });

  it("decodes the sample config", () => {
    const config = decodeConfig(hexToBytes(vectors.layouts.config.sampleHex));
    expect(plain(config)).toEqual(vectors.layouts.config.sample);
  });

  it("decodes the sample step event, directly and from emit_event data", () => {
    const bytes = hexToBytes(vectors.layouts.stepEvent.sampleHex);
    expect(plain(decodeStepEvent(bytes))).toEqual(vectors.layouts.stepEvent.sample);
    const ix = new Uint8Array(16 + bytes.length);
    ix.set(INSTRUCTION_DISCRIMINATORS.emitEvent);
    ix.set(STEP_EVENT_DISCRIMINATOR, 8);
    ix.set(bytes, 16);
    expect(plain(decodeStepEventInstruction(ix))).toEqual(vectors.layouts.stepEvent.sample);
    expect(decodeStepEventInstruction(ix.subarray(1))).toBeNull();
  });

  it("finds step events in JSON-RPC transactions", () => {
    const bytes = hexToBytes(vectors.layouts.stepEvent.sampleHex);
    const ix = new Uint8Array(16 + bytes.length);
    ix.set(INSTRUCTION_DISCRIMINATORS.emitEvent);
    ix.set(STEP_EVENT_DISCRIMINATOR, 8);
    ix.set(bytes, 16);
    const data = getBase58Decoder().decode(ix);
    const other = address("11111111111111111111111111111111");
    const payer = address("Vote111111111111111111111111111111111111111");
    // getTransaction: indexes run over static keys, then loaded writable, then readonly.
    const fetched = stepEventsFromRpcTransaction({
      accountKeys: [payer, other],
      loadedAddresses: { writable: [other], readonly: [PROGRAM_ID] },
      innerInstructions: [
        {
          instructions: [
            { programIdIndex: 1, data },
            { programIdIndex: 3, data },
          ],
        },
      ],
    });
    expect(fetched.map(plain)).toEqual([vectors.layouts.stepEvent.sample]);
    // simulateTransaction reports the program id itself.
    const simulated = stepEventsFromRpcTransaction({
      accountKeys: [],
      innerInstructions: [
        {
          instructions: [
            { programId: PROGRAM_ID, data },
            { programId: other, data },
          ],
        },
      ],
    });
    expect(simulated.map(plain)).toEqual([vectors.layouts.stepEvent.sample]);
  });

  it("rejects wrong discriminators and sizes", () => {
    const bytes = hexToBytes(vectors.layouts.policy.sampleHex);
    bytes[0] = bytes[0]! ^ 1;
    expect(() => decodePolicy(bytes)).toThrow(/discriminator/);
    expect(() => decodeConfig(new Uint8Array(10))).toThrow(/bytes/);
  });
});

describe("instruction parameters", () => {
  const p = vectors.params;
  const hex = (bytes: Uint8Array) => bytesToHex(bytes);

  it("create_policy", () => {
    const v = p.createPolicy.value;
    const bytes = encodeCreatePolicy({
      policyId: big(v.policyId),
      collateral: big(v.collateral),
      curve: curve(v.curve),
      maxSlippageBps: v.maxSlippageBps,
      tipLamports: big(v.tipLamports),
      tipDeposit: big(v.tipDeposit),
      minEntryPrice: big(v.minEntryPrice),
      maxEntryPrice: big(v.maxEntryPrice),
      venue: venue(v.venue),
      childSubaccount: v.childSubaccount,
      limitPrice: big(v.limitPrice),
    });
    expect(hex(bytes)).toBe(p.createPolicy.hex);
  });

  it("rebalance, update_curve, close_policy, top_up_tips", () => {
    expect(
      hex(
        encodeRebalance({
          venue: venue(p.rebalance.value.venue),
          recordOnly: p.rebalance.value.recordOnly,
        }),
      ),
    ).toBe(p.rebalance.hex);
    const u = p.updateCurve.value;
    expect(
      hex(
        encodeUpdateCurve({
          curve: curve(u.curve),
          maxSlippageBps: u.maxSlippageBps,
          tipLamports: big(u.tipLamports),
          venue: venue(u.venue),
        }),
      ),
    ).toBe(p.updateCurve.hex);
    const c = p.closePolicy.value;
    expect(
      hex(encodeClosePolicy({ maxSlippageBps: c.maxSlippageBps, venue: venue(c.venue) })),
    ).toBe(p.closePolicy.hex);
    const pc = p.partialClose.value;
    expect(
      hex(
        encodePartialClose({
          shareBps: pc.shareBps,
          maxSlippageBps: pc.maxSlippageBps,
          venue: venue(pc.venue),
        }),
      ),
    ).toBe(p.partialClose.hex);
    expect(hex(encodeTopUpTips({ amount: big(p.topUpTips.value.amount) }))).toBe(p.topUpTips.hex);
  });

  it("config parameters", () => {
    const i = p.initializeConfig.value;
    const init = {
      maxPriceAgeSlots: big(i.maxPriceAgeSlots),
      flightFeeBps: i.flightFeeBps,
      flightEnabled: i.flightEnabled,
      flightBuilderAuthority: address(i.flightBuilderAuthority) as Address,
      flightBuilderTraderAccount: address(i.flightBuilderTraderAccount) as Address,
    };
    expect(hex(encodeInitializeConfig(init))).toBe(p.initializeConfig.hex);
    const u = p.updateConfig.value;
    expect(
      hex(
        encodeUpdateConfig({
          maxPriceAgeSlots: big(u.maxPriceAgeSlots),
          flightFeeBps: u.flightFeeBps,
          flightEnabled: u.flightEnabled,
          flightBuilderAuthority: address(u.flightBuilderAuthority),
          flightBuilderTraderAccount: address(u.flightBuilderTraderAccount),
          newPoliciesPaused: u.newPoliciesPaused,
        }),
      ),
    ).toBe(p.updateConfig.hex);
  });

  it("stub venue parameters encode to nothing", () => {
    // Only the record-only flag.
    expect(hex(encodeRebalance({ venue: null }))).toBe("00");
    expect(hex(encodeRebalance({ venue: null, recordOnly: true }))).toBe("01");
  });
});

describe("Phoenix instructions built in TypeScript", () => {
  it("Flight set_onboarder_signer matches the Rise builder", async () => {
    const v = vectors.phoenixInstructions.flightSetOnboarderSigner;
    const ix = await setOnboarderSignerInstruction({
      builderAuthority: address(v.builderAuthority),
      signer: address(v.signer),
    });
    expect(ix.programAddress).toBe(v.programId);
    expect(bytesToHex(ix.data as Uint8Array)).toBe(v.dataHex);
    expect(
      ix.accounts!.map((a) => ({
        address: a.address,
        writable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER,
        signer: a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER,
      })),
    ).toEqual(v.accounts);
  });
});
