import type { KeyPairSigner, Rpc, SolanaRpcApi } from "@solana/kit";
import { describe, expect, it } from "vitest";

import type { PriceFeed } from "../src/prices.js";
import { handle, type ControlContext } from "../src/server.js";
import type { Deployment } from "../src/setup.js";

const deployment = {
  cluster: "localnet",
  venue: "stub",
  markets: [{ symbol: "SOL" }],
} as unknown as Deployment;

function context(feed: Partial<PriceFeed> = {}): ControlContext {
  return {
    rpc: {} as Rpc<SolanaRpcApi>,
    admin: {} as KeyPairSigner,
    deployment,
    feed: feed as PriceFeed,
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
