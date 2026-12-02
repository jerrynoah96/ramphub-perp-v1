import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import {
  PhoenixFeed,
  sameInstructions,
  type MirrorMessage,
  type PhoenixDeployment,
} from "../src/phoenix.js";
import { PhoenixLive } from "../src/phoenixLive.js";

const deployment = {
  usdcDecimals: 6,
  markets: [
    {
      symbol: "SOL",
      assetId: 2,
      address: address("11111111111111111111111111111111"),
      spline: address("11111111111111111111111111111111"),
      // The fixture's SOL market: $0.001 ticks, 0.01 SOL lots.
      tickSize: "10",
      baseLotDecimals: 2,
      maxLeverage: 25,
      maintenanceFactorBps: 5000,
      takerFeePpm: 350,
    },
  ],
} as unknown as PhoenixDeployment;

function setup() {
  const live = new PhoenixLive(["SOL"]);
  const sent: MirrorMessage[] = [];
  const feed = new PhoenixFeed(deployment, live, {
    send: (m) => sent.push(m),
    stop: () => undefined,
  });
  live.handle(
    JSON.stringify({
      channel: "marketStatsV2",
      stats: [{ symbol: "SOL", markPrice: 120.05, oraclePrice: 120.0, currentFundingRate: 0.0005 }],
    }),
  );
  live.handle(
    JSON.stringify({
      channel: "orderbook",
      symbol: "SOL",
      orderbook: {
        bids: [
          [119.99, 10],
          [119.98, 20],
        ],
        asks: [
          [120.01, 5],
          [120.02, 7],
        ],
      },
    }),
  );
  return { live, feed, sent };
}

describe("PhoenixFeed", () => {
  it("sends the live mark, oracle price and book, one message per market at a time", async () => {
    const { feed, sent } = setup();
    feed.tick();
    feed.tick();
    expect(sent).toEqual([
      {
        symbol: "SOL",
        mark: 120.05,
        spot: 120.0,
        bids: [
          [119.99, 10],
          [119.98, 20],
        ],
        asks: [
          [120.01, 5],
          [120.02, 7],
        ],
      },
    ]);
    feed.onMirrorEvent({ event: "mirrored", symbol: "SOL", mark: 120.05 });
    feed.tick();
    expect(sent).toHaveLength(2);
    expect(await feed.prices()).toEqual({ SOL: 120.05 });
    expect(feed.modes()).toEqual({ SOL: "live" });
    expect(feed.history("sol").map((s) => s.usd)).toEqual([120.05, 120.05]);
  });

  it("holds a market set by hand and shifts the live book to it", async () => {
    const { feed, sent } = setup();
    await feed.set("SOL", 110);
    expect(feed.modes()).toEqual({ SOL: "manual" });
    const message = sent.at(-1)!;
    expect(message.mark).toBe(110);
    expect(message.spot).toBe(110);
    // Live mid 120.00: every level moves down by 10.
    expect(message.bids.map(([p]) => p)).toEqual([109.99, 109.98].map((p) => expect.closeTo(p, 9)));
    expect(message.asks.map(([p, q]) => [p, q])).toEqual([
      [expect.closeTo(110.01, 9), 5],
      [expect.closeTo(110.02, 9), 7],
    ]);
    feed.follow();
    expect(feed.modes()).toEqual({ SOL: "live" });
    expect(feed.message("SOL")?.mark).toBe(120.05);
  });

  it("walks a queued path one price per refresh", () => {
    const { feed, sent } = setup();
    feed.queuePath("SOL", [118, 117]);
    feed.tick();
    feed.onMirrorEvent({ event: "mirrored", symbol: "SOL", mark: 118 });
    feed.tick();
    expect(sent.map((m) => m.mark)).toEqual([118, 117]);
    expect(feed.modes()).toEqual({ SOL: "manual" });
  });

  it("converts the book the mirror reads back to USD and units", () => {
    const { feed } = setup();
    feed.onMirrorEvent({
      event: "book",
      symbol: "SOL",
      bids: [[119_990, 1_000]],
      asks: [[120_010, 250]],
    });
    expect(feed.book("SOL")).toEqual({
      bids: [[expect.closeTo(119.99, 9), 10]],
      asks: [[expect.closeTo(120.01, 9), 2.5]],
    });
  });

  it("sends nothing before the live market is known", () => {
    const live = new PhoenixLive(["SOL"]);
    const sent: MirrorMessage[] = [];
    const feed = new PhoenixFeed(deployment, live, { send: (m) => sent.push(m), stop: () => {} });
    feed.tick();
    expect(sent).toEqual([]);
  });
});

describe("the local onboarding API's transaction check", () => {
  const ix = (data: number[], writable = true) => ({
    programId: "P",
    data,
    keys: [
      { pubkey: "A", isSigner: true, isWritable: writable },
      { pubkey: "B", isSigner: false, isWritable: false },
    ],
  });

  it("accepts the same instructions whatever the field order", () => {
    const reordered = [{ keys: ix([1, 2]).keys, programId: "P", data: [1, 2] }];
    expect(sameInstructions(reordered, [ix([1, 2])])).toBe(true);
  });

  it("refuses any difference in data, accounts, roles or count", () => {
    expect(sameInstructions([ix([1, 3])], [ix([1, 2])])).toBe(false);
    expect(sameInstructions([ix([1, 2], false)], [ix([1, 2])])).toBe(false);
    expect(sameInstructions([ix([1, 2]), ix([9])], [ix([1, 2])])).toBe(false);
    const moved = ix([1, 2]);
    moved.keys.reverse();
    expect(sameInstructions([moved], [ix([1, 2])])).toBe(false);
  });
});
