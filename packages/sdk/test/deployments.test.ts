import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  EMBER_PROGRAM_ID,
  FLIGHT_PROGRAM_ID,
  HAWKEYE_PROGRAM_ID,
  PHOENIX_DEPLOYMENTS,
  PHOENIX_ENV,
  PHOENIX_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  USDC_MINT,
  resolvePhoenixEnv,
} from "../src/index";

/** Written by the program's tests from Rise's constants and PDA seeds. */
const addresses = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../test-vectors/program-codec.json", import.meta.url)),
    "utf8",
  ),
).phoenixAddresses;

describe("Phoenix deployments", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("match Rise for production and the beta", () => {
    expect(PHOENIX_DEPLOYMENTS.production).toEqual(addresses.production);
    expect(PHOENIX_DEPLOYMENTS.beta).toEqual(addresses.beta);
    expect({
      hawkeyeProgram: HAWKEYE_PROGRAM_ID,
      emberProgram: EMBER_PROGRAM_ID,
      flightProgram: FLIGHT_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    }).toEqual(addresses.shared);
  });

  it("selects the beta only when asked, as Rise's PHOENIX_ENV does", () => {
    expect(resolvePhoenixEnv("beta")).toBe("beta");
    expect(resolvePhoenixEnv(" BETA ")).toBe("beta");
    for (const value of [undefined, "", "production", "prod", "mainnet"]) {
      expect(resolvePhoenixEnv(value)).toBe("production");
    }
  });

  it("uses production by default", () => {
    expect(PHOENIX_ENV).toBe("production");
    expect(PHOENIX_PROGRAM_ID).toBe(addresses.production.phoenixProgram);
    expect(USDC_MINT).toBe(addresses.production.usdcMint);
  });

  it("uses the beta's addresses everywhere when loaded with PHOENIX_ENV=beta", async () => {
    vi.stubEnv("PHOENIX_ENV", "beta");
    vi.resetModules();
    const beta = await import("../src/index");
    expect(beta.PHOENIX_ENV).toBe("beta");
    expect(beta.PHOENIX_PROGRAM_ID).toBe(addresses.beta.phoenixProgram);
    expect(beta.PHOENIX_GLOBAL_CONFIG).toBe(addresses.beta.globalConfig);
    expect(beta.MAINNET_COLLATERAL).toEqual({
      usdcMint: addresses.beta.usdcMint,
      emberState: addresses.beta.emberState,
      emberVault: addresses.beta.emberVault,
    });
    // PDAs derive under the beta program.
    const authority = address("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
    const [expected] = await getProgramDerivedAddress({
      programAddress: address(addresses.beta.phoenixProgram),
      seeds: ["trader", getAddressEncoder().encode(authority), Uint8Array.from([0, 0])],
    });
    expect(await beta.phoenixTraderAddress(authority, 0)).toBe(expected);
  });
});
