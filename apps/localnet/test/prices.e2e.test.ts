/**
 * The price feed following a live source on a local validator, and a market
 * set by hand staying put until it is handed back. Needs the stub build and
 * solana-test-validator.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PriceFeed } from "../src/prices.js";
import { localClusterAvailable, startFixtureCluster, type FixtureCluster } from "../src/testing.js";

describe.skipIf(!localClusterAvailable())(
  "price feed in live mode",
  () => {
    let cluster: FixtureCluster;
    let feed: PriceFeed;
    let live = 105;
    const asked: string[][] = [];

    beforeAll(async () => {
      cluster = await startFixtureCluster(18_999);
      feed = new PriceFeed(cluster.rpc, cluster.deployment, cluster.admin, () => undefined, {
        noiseBps: 50,
        live: async (symbols) => {
          asked.push(symbols);
          return new Map([["FIX", live]]);
        },
      });
    }, 120_000);

    afterAll(async () => {
      await cluster?.stop();
    });

    it("publishes the live price, without noise", async () => {
      await feed.tick();
      expect(await feed.prices()).toEqual({ FIX: 105 });
      expect(feed.modes()).toEqual({ FIX: "live" });
      expect(feed.history("FIX").map((s) => s.usd)).toEqual([105]);
    });

    it("keeps a market set by hand until it follows the live price again", async () => {
      await feed.set("FIX", 90);
      expect(feed.modes()).toEqual({ FIX: "manual" });
      live = 110;
      asked.length = 0;
      await feed.tick();
      expect(asked).toEqual([]);
      expect(await feed.prices()).toEqual({ FIX: 90 });

      feed.follow("fix");
      expect(feed.modes()).toEqual({ FIX: "live" });
      await feed.tick();
      expect(await feed.prices()).toEqual({ FIX: 110 });
    });

    it("holds the last price when the live source fails", async () => {
      const failing = new PriceFeed(
        cluster.rpc,
        cluster.deployment,
        cluster.admin,
        () => undefined,
        {
          live: async () => {
            throw new Error("offline");
          },
        },
      );
      await failing.tick();
      expect(await failing.prices()).toEqual({ FIX: 110 });
    });
  },
  180_000,
);
