import { describe, expect, it } from "vitest";

import type { MarketFeed } from "../src/prices.js";
import { callerIp, handle, type ControlContext } from "../src/server.js";

const deployment = { cluster: "localnet", venue: "stub", markets: [{ symbol: "SOL" }] };

function context(
  feed: Partial<MarketFeed> = {},
  extra: Partial<ControlContext> = {},
): ControlContext {
  return {
    deployment,
    feed: feed as MarketFeed,
    fund: async (wallet, amounts) => ({ wallet, ...amounts }),
    ...extra,
  };
}

describe("control API", () => {
  it("serves the deployment and prices", async () => {
    expect(await handle(context(), "GET", "/deployment", {})).toBe(deployment);
    const prices = { SOL: 150 };
    expect(await handle(context({ prices: async () => prices }), "GET", "/prices", {})).toBe(
      prices,
    );
  });

  it("moves prices through the feed", async () => {
    const calls: unknown[] = [];
    const feed = {
      set: async (symbol: string, usd: number) => {
        calls.push([symbol, usd]);
        return [];
      },
      queuePath: (symbol: string, prices: number[]) => calls.push([symbol, prices]),
    };
    expect(await handle(context(feed), "POST", "/price", { symbol: "sol", usd: "142.5" })).toEqual({
      symbol: "SOL",
      usd: 142.5,
      floorsExecuted: [],
    });
    await handle(context(feed), "POST", "/path", { symbol: "SOL", prices: [1, 2] });
    expect(calls).toEqual([
      ["SOL", 142.5],
      ["SOL", [1, 2]],
    ]);
  });

  it("reports and resets which markets follow the live price", async () => {
    const followed: (string | undefined)[] = [];
    const feed = {
      modes: () => ({ SOL: "live" as const }),
      follow: (symbol?: string) => followed.push(symbol),
    };
    expect(await handle(context(feed), "GET", "/modes", {})).toEqual({ SOL: "live" });
    await handle(context(feed), "POST", "/live", { symbol: "sol" });
    await handle(context(feed), "POST", "/live", {});
    expect(followed).toEqual(["SOL", undefined]);
  });

  it("funds a wallet and serves the local order book", async () => {
    const wallet = "11111111111111111111111111111111";
    expect(await handle(context(), "POST", "/fund", { wallet, usdc: 5 })).toEqual({
      wallet,
      usdc: 5,
    });
    const book = { bids: [[1, 2]], asks: [] };
    const query = new URLSearchParams({ symbol: "sol" });
    expect(await handle(context({}, { book: () => book }), "GET", "/book", {}, query)).toBe(book);
    await expect(handle(context(), "GET", "/book", {}, query)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("plays Phoenix's builder onboarding API, checking its inputs", async () => {
    const calls: unknown[] = [];
    const onboarding = {
      build: async (request: unknown) => {
        calls.push(["build", request]);
        return { built: true } as never;
      },
      send: async (request: unknown) => {
        calls.push(["send", request]);
        return { signature: "sig" } as never;
      },
    };
    const c = context({}, { onboarding });
    const body = { traderAuthority: "A", txFeePayer: "P", maxPositions: 32 };
    expect(await handle(c, "POST", "/v1/exchange/build-register-ixs", body)).toEqual({
      built: true,
    });
    expect(
      await handle(c, "POST", "/v1/exchange/send-register-ixs", { ...body, transaction: "dHg=" }),
    ).toEqual({ signature: "sig" });
    expect(calls).toEqual([
      ["build", body],
      ["send", { ...body, transaction: "dHg=" }],
    ]);
    await expect(
      handle(c, "POST", "/v1/exchange/build-register-ixs", { txFeePayer: "P" }),
    ).rejects.toThrow(/traderAuthority is required/);
    await expect(
      handle(c, "POST", "/v1/exchange/build-register-ixs", { ...body, maxPositions: 200 }),
    ).rejects.toThrow(/32 to 128/);
    await expect(handle(c, "POST", "/v1/exchange/send-register-ixs", body)).rejects.toThrow(
      /transaction is required/,
    );
    await expect(
      handle(context(), "POST", "/v1/exchange/build-register-ixs", body),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("rejects bad requests with a reason", async () => {
    const c = context();
    await expect(handle(c, "POST", "/price", { symbol: "DOGE", usd: 1 })).rejects.toThrow(
      /unknown market DOGE/,
    );
    await expect(handle(c, "POST", "/price", { symbol: "SOL", usd: -1 })).rejects.toThrow(
      /usd must be a positive number/,
    );
    await expect(handle(c, "POST", "/path", { symbol: "SOL", prices: [] })).rejects.toThrow(
      /non-empty/,
    );
    await expect(handle(c, "POST", "/fund", { wallet: "nope" })).rejects.toThrow(/Solana address/);
    await expect(handle(c, "GET", "/nothing", {})).rejects.toMatchObject({ status: 404 });
  });
});

describe("callerIp", () => {
  it("takes the address the proxy appended, not one the caller wrote", () => {
    const spoofed = { "x-forwarded-for": "1.2.3.4, 5.6.7.8, 203.0.113.9" };
    expect(callerIp(spoofed, "10.0.0.1", true)).toBe("203.0.113.9");
    expect(callerIp({ "x-forwarded-for": "203.0.113.9" }, "10.0.0.1", true)).toBe("203.0.113.9");
    expect(callerIp({ "x-forwarded-for": ["1.2.3.4", "203.0.113.9"] }, "10.0.0.1", true)).toBe(
      "203.0.113.9",
    );
  });

  it("ignores the header unless the proxy is trusted", () => {
    expect(callerIp({ "x-forwarded-for": "1.2.3.4" }, "10.0.0.1", false)).toBe("10.0.0.1");
    expect(callerIp({}, "10.0.0.1", true)).toBe("10.0.0.1");
    expect(callerIp({}, undefined, false)).toBe("unknown");
  });
});
