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
  exchangeKeysFromView,
  exchangeKeysViewFromChain,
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

describe("exchange keys from the chain", () => {
  const keys = {
    rootAuthority: address("11111111111111111111111111111111"),
    riskAuthority: address("GhcyhaiSvr6Sd9FDp5Bpe4LT4ny4WqZfwZEvnFxAgMgE"),
    marketAuthority: address("GhcyhaiSvr6Sd9FDp5Bpe4LT4ny4WqZfwZEvnFxAgMgE"),
    canonicalMint: address("pHUSDSe4QXzGZGFSCv4LhMk7TH4cgTsMeHsNENMxDXU"),
    globalVault: address("2NxL3gohDuGJQp1K9eDAFsZ7cQNKvUTGF5Wmm8kEyuH6"),
    perpAssetMap: address("7irxv1nFj31uL1uoZjFLdkQjk9641wzB3vBuxYyjD7Uy"),
    globalTraderIndexHeader: address("FM1vMCjYY2zRgqc7DMQFastpjQfaaJEDmoCEhYh8roZx"),
    activeTraderBufferHeader: address("xtJ6kdUf6N9SqLztv3zdwgn4htaiiseiEJMseikotXF"),
    withdrawQueue: address("8UogYpjS6Hv3sFvD56o742F76oDbPZS9xCU3FiK6EiUv"),
  };
  /** A multi-arena header prefix with `num_arenas` at byte 52. */
  const header = (arenas: number) => {
    const data = new Uint8Array(80);
    new DataView(data.buffer).setUint16(52, arenas, true);
    return data;
  };
  const config = address("3CkM38UaZW6nyTJku4ABE5jjS5AComQErrkd55LGTfxa");

  it("rebuilds the API's view, which exchangeKeysFromView reads back", () => {
    const view = exchangeKeysViewFromChain(config, keys, {
      globalTraderIndex: header(1),
      activeTraderBuffer: header(1),
    });
    expect(exchangeKeysFromView(view)).toEqual({
      globalConfig: config,
      perpAssetMap: keys.perpAssetMap,
      globalTraderIndex: [keys.globalTraderIndexHeader],
      activeTraderBuffer: [keys.activeTraderBufferHeader],
      canonicalMint: keys.canonicalMint,
      globalVault: keys.globalVault,
      withdrawQueue: keys.withdrawQueue,
      riskAuthority: keys.riskAuthority,
      marketAuthority: keys.marketAuthority,
    });
  });

  it("refuses an exchange whose arenas the chain does not name", () => {
    expect(() =>
      exchangeKeysViewFromChain(config, keys, {
        globalTraderIndex: header(2),
        activeTraderBuffer: header(1),
      }),
    ).toThrow(/globalTraderIndex has 2 arenas/);
    expect(() =>
      exchangeKeysViewFromChain(config, keys, {
        globalTraderIndex: header(1),
        activeTraderBuffer: new Uint8Array(10),
      }),
    ).toThrow(/too short/);
  });
});
