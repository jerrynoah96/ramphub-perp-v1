import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import {
  CHILD_SUBACCOUNT_INDEX,
  MAX_CHILD_SUBACCOUNT,
  chooseChildSubaccount,
  GLOBAL_CONFIG_DISCRIMINATOR,
  PERP_ASSET_MAP_DISCRIMINATOR,
  PARENT_SUBACCOUNT_INDEX,
  PHOENIX_GLOBAL_CONFIG,
  associatedTokenAddress,
  bytesToHex,
  conditionalOrdersAddress,
  decodeGlobalKeys,
  decodePerpMarkets,
  exchangeKeysFromView,
  Onboarding,
  splineAddress,
  venueLookupTableAddresses,
  venueTail,
  phoenixTraderAddress,
  ticksToUsd,
  usdToTicks,
  verifyExchangeKeys,
} from "../src/index";

const prefix = new Uint8Array(
  readFileSync(
    fileURLToPath(
      new URL(
        "../../../programs/ramphub-perp/tests/fixtures/mainnet-perp-asset-map.prefix.bin",
        import.meta.url,
      ),
    ),
  ),
);

const sha8 = (preimage: string) => createHash("sha256").update(preimage).digest("hex").slice(0, 16);

describe("Phoenix account readers", () => {
  it("discriminators", () => {
    expect(bytesToHex(GLOBAL_CONFIG_DISCRIMINATOR)).toBe(sha8("account:global_configuration"));
    expect(bytesToHex(PERP_ASSET_MAP_DISCRIMINATOR)).toBe(sha8("account:perp_asset_map"));
  });

  it("reads the mainnet perp asset map snapshot like the program", () => {
    const markets = decodePerpMarkets(prefix);
    // 45 slots, one tombstone (same as the Rust reader test).
    expect(markets).toHaveLength(44);
    const bySymbol = new Map(markets.map((m) => [m.symbol, m]));
    for (const [symbol, leverage, decimals] of [
      ["SOL", 15n, 2],
      ["BTC", 20n, 4],
      ["ETH", 20n, 3],
    ] as const) {
      const market = bySymbol.get(symbol);
      expect(market, symbol).toBeDefined();
      expect(market!.tier0MaxLeverage).toBe(leverage);
      expect(market!.baseLotDecimals).toBe(decimals);
      expect(market!.tickSize).toBe(100n);
      expect(market!.maintenanceFactorBps).toBe(5_000);
      expect(market!.markPriceTicks).toBeGreaterThan(0n);
    }
    const sol = bySymbol.get("SOL")!;
    // Round trip through USD.
    expect(usdToTicks(ticksToUsd(sol.markPriceTicks, sol), sol)).toBe(sol.markPriceTicks);
  });
});

describe("Phoenix PDAs", () => {
  // Rise localnet fixture: taker0's authority, trader account and fake USDC ATA.
  const taker0 = address("7isfNVgkf2Wz22DRuB1Yipdk7pLz3wVG8vroJCCQpVKX");

  it("trader PDA matches the Rise fixture", async () => {
    expect(await phoenixTraderAddress(taker0, PARENT_SUBACCOUNT_INDEX)).toBe(
      "GHkq1eHeZGi96RmGPZ23e3BDEcdfpPzsPwpYdm17SWgc",
    );
    expect(await phoenixTraderAddress(taker0, CHILD_SUBACCOUNT_INDEX)).not.toBe(
      "GHkq1eHeZGi96RmGPZ23e3BDEcdfpPzsPwpYdm17SWgc",
    );
  });

  it("associated token address matches the Rise fixture", async () => {
    expect(
      await associatedTokenAddress(taker0, address("CN3tY5cGA7CwgEZsgdTW7FaLXkK9NkdtDbb9ix6U11vT")),
    ).toBe("3GZzGngsEc9fLD2C8VJuzE57nULwUJUrA2gLhDHy1bSm");
  });

  it("conditional orders PDA is derived from the trader", async () => {
    const a = await conditionalOrdersAddress(
      address("GHkq1eHeZGi96RmGPZ23e3BDEcdfpPzsPwpYdm17SWgc"),
    );
    expect(a).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  });
});

describe("Phoenix trader positions", () => {
  it("match the Rise trader view on the shared sample", async () => {
    const { readFileSync: read } = await import("node:fs");
    const vectors = JSON.parse(
      read(
        fileURLToPath(new URL("../../../test-vectors/program-codec.json", import.meta.url)),
        "utf8",
      ),
    );
    const { decodeTraderPositions, traderBaseLots, hexToBytes } = await import("../src/index.js");
    const data = hexToBytes(vectors.phoenixTrader.hex);
    const positions = decodeTraderPositions(data).map((p) => ({
      assetId: p.assetId,
      baseLots: p.baseLots.toString(),
    }));
    expect(positions).toEqual(vectors.phoenixTrader.positions);
    expect(traderBaseLots(data, 7)).toBe(-1234n);
    expect(traderBaseLots(data, 99)).toBe(0n);
    expect(bytesToHex(data.subarray(0, 8))).toBe(sha8("account:trader"));
  });
});

describe("exchange keys", () => {
  const fixture = (name: string) =>
    fileURLToPath(
      new URL(`../../../programs/ramphub-perp/tests/fixtures/${name}`, import.meta.url),
    );
  const globalConfig = new Uint8Array(readFileSync(fixture("mainnet-global-config.bin")));
  const view = JSON.parse(readFileSync(fixture("mainnet-exchange-keys.json"), "utf8"));

  it("reads the mainnet global configuration", () => {
    const keys = decodeGlobalKeys(globalConfig);
    expect(keys.perpAssetMap).toBe("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC");
    expect(keys.canonicalMint).toBe("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");
  });

  it("accepts API keys that match the chain", () => {
    const keys = exchangeKeysFromView(view);
    expect(keys.globalConfig).toBe(PHOENIX_GLOBAL_CONFIG);
    expect(() => verifyExchangeKeys(keys, globalConfig)).not.toThrow();
  });

  it("rejects keys that disagree with the chain", () => {
    const keys = exchangeKeysFromView({ ...view, globalVault: view.withdrawQueue });
    expect(() => verifyExchangeKeys(keys, globalConfig)).toThrow(/globalVault/);
  });
});

describe("lookup table", () => {
  it("covers the shared accounts of a create_policy tail without duplicates", async () => {
    const fixture = (name: string) =>
      fileURLToPath(
        new URL(`../../../programs/ramphub-perp/tests/fixtures/${name}`, import.meta.url),
      );
    const exchange = exchangeKeysFromView(
      JSON.parse(readFileSync(fixture("mainnet-exchange-keys.json"), "utf8")),
    );
    const orderbook = address("HFjXg3xNthvP2fTfMXefCu8KMbckKyWmB1PAPwdjU391");
    const market = { symbol: "NFLX", orderbook, spline: await splineAddress(orderbook) };
    const table = await venueLookupTableAddresses({ exchange, markets: [market] });
    expect(new Set(table).size).toBe(table.length);
    expect(table.length).toBeLessThanOrEqual(256);

    // Every account of a funding tail except the policy's own is covered.
    const traders = {
      parentTrader: address("11111111111111111111111111111112"),
      childTrader: address("11111111111111111111111111111113"),
      conditionalOrders: address("11111111111111111111111111111114"),
      authorityUsdc: address("11111111111111111111111111111115"),
      authorityPhoenix: address("11111111111111111111111111111116"),
    };
    const tail = await venueTail({
      funding: true,
      exchange,
      market,
      traders,
      onboarding: Onboarding.Delegated,
    });
    const own = new Set<string>(Object.values(traders));
    const missing = tail.map((a) => a.address).filter((a) => !own.has(a) && !table.includes(a));
    expect(missing).toEqual([]);
  });
});

describe("chooseChildSubaccount", () => {
  const authority = address("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");

  it("picks an index from 1 to 100 whose child does not exist", async () => {
    const taken = new Set([await phoenixTraderAddress(authority, 51)]);
    // The first draw lands on the taken 51, the second on 100.
    const draws = [0.505, 0.999];
    const index = await chooseChildSubaccount(
      authority,
      async (account) => taken.has(account),
      () => draws.shift()!,
    );
    expect(index).toBe(100);
    for (const r of [0, 0.5, 0.9999]) {
      const i = await chooseChildSubaccount(
        authority,
        async () => false,
        () => r,
      );
      expect(i).toBeGreaterThanOrEqual(1);
      expect(i).toBeLessThanOrEqual(MAX_CHILD_SUBACCOUNT);
    }
  });

  it("gives up when every draw is taken", async () => {
    await expect(chooseChildSubaccount(authority, async () => true)).rejects.toThrow(
      /no free child subaccount/,
    );
  });
});
