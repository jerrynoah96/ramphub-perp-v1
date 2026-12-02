import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AccountRole, address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import {
  OnboardingRejected,
  PHOENIX_PROGRAM_ID,
  REGISTER_TRADER_DISCRIMINATOR,
  SET_TRADER_CAPABILITIES_DELEGATED_DISCRIMINATOR,
  checkOnboardingResponse,
  type BuildRegisterIxsResponse,
} from "../src/index";

/** A response captured read-only from the live API (2026-10-06). */
const captured = JSON.parse(
  readFileSync(
    join(__dirname, "../../../crates/phoenix-localnet/tests/fixtures/phoenix-build-register.json"),
    "utf8",
  ),
) as {
  request: { traderAuthority: string; txFeePayer: string };
  response: BuildRegisterIxsResponse;
};

const expected = {
  traderAuthority: address(captured.request.traderAuthority),
  feePayer: address(captured.request.txFeePayer),
};
const fresh = (): BuildRegisterIxsResponse => structuredClone(captured.response);
const discriminator = (name: string) =>
  Uint8Array.from(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8));

describe("Phoenix builder onboarding", () => {
  it("uses Phoenix's discriminators", () => {
    expect(REGISTER_TRADER_DISCRIMINATOR).toEqual(discriminator("register_trader"));
    expect(SET_TRADER_CAPABILITIES_DELEGATED_DISCRIMINATOR).toEqual(
      discriminator("set_trader_capabilities_delegated"),
    );
  });

  it("accepts the live API's answer and keeps every account role", async () => {
    const instructions = await checkOnboardingResponse(fresh(), expected);
    expect(instructions).toHaveLength(2);
    expect(instructions.every((ix) => ix.programAddress === PHOENIX_PROGRAM_ID)).toBe(true);
    const payer = instructions[0]!.accounts!.find((a) => a.address === expected.feePayer)!;
    expect(payer.role).toBe(AccountRole.WRITABLE_SIGNER);
    const onboarder = instructions[1]!.accounts![3]!;
    expect(onboarder.address).toBe(captured.response.traderOnboarder);
    expect(onboarder.role).toBe(AccountRole.READONLY_SIGNER);
  });

  it("accepts an onboarding of an already registered trader", async () => {
    const response = fresh();
    response.instructions = response.instructions.slice(1);
    response.includeRegisterTrader = false;
    expect(await checkOnboardingResponse(response, expected)).toHaveLength(1);
  });

  const rejects = async (change: (r: BuildRegisterIxsResponse) => void, reason: RegExp) => {
    const response = fresh();
    change(response);
    await expect(checkOnboardingResponse(response, expected)).rejects.toThrow(OnboardingRejected);
    await expect(checkOnboardingResponse(response, expected)).rejects.toThrow(reason);
  };

  it("rejects an answer for another trader or fee payer", async () => {
    await rejects((r) => (r.traderPda = expected.feePayer), /different trader/);
    await rejects((r) => (r.txFeePayer = r.traderPda), /different fee payer/);
    await rejects(
      (r) => (r.instructions[0]!.keys[4]!.pubkey = r.traderOnboarder),
      /register_trader has unexpected accounts/,
    );
  });

  it("rejects anything but the two Phoenix instructions", async () => {
    await rejects(
      (r) =>
        r.instructions.push({
          programId: "11111111111111111111111111111111",
          data: [2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0],
          keys: [
            { pubkey: r.txFeePayer, isSigner: true, isWritable: true },
            { pubkey: r.traderOnboarder, isSigner: false, isWritable: true },
          ],
        }),
      /not one or two instructions/,
    );
    await rejects(
      (r) => (r.instructions[1]!.programId = "11111111111111111111111111111111"),
      /an instruction for/,
    );
    await rejects((r) => (r.instructions[0]!.data[0] = 0), /not register_trader/);
    await rejects((r) => r.instructions.reverse(), /not register_trader/);
  });

  it("rejects the fee payer signing for anything else", async () => {
    await rejects(
      (r) =>
        r.instructions[1]!.keys.push({ pubkey: r.txFeePayer, isSigner: true, isWritable: true }),
      /set_trader_capabilities_delegated has unexpected accounts/,
    );
    await rejects(
      (r) =>
        (r.instructions[1]!.keys[4] = {
          pubkey: "11111111111111111111111111111112",
          isSigner: true,
          isWritable: false,
        }),
      /unexpected signer/,
    );
  });

  it("rejects an onboarding that leaves a trading right off", async () => {
    await rejects((r) => (r.instructions[1]!.data[13] = 0), /every trading right/);
    await rejects((r) => (r.instructions[0]!.data[8] = 200), /unexpected parameters/);
    await rejects((r) => (r.instructions[0]!.data[17] = 1), /not the parent trader/);
  });
});
