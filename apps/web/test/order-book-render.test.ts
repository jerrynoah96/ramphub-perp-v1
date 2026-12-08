import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import { OrderBook } from "../components/terminal/order-book";
import type { Market } from "../lib/market";
import { normaliseBook } from "../lib/orderbook";

const market: Market = {
  symbol: "SOL",
  name: "Solana",
  venue: "phoenix",
  address: address("11111111111111111111111111111111"),
  assetId: 0,
  tickSize: 1n,
  baseLotDecimals: 2,
  maxLeverage: 20,
  maintenanceFactorBps: 5000,
  takerFeePpm: 350,
  markPriceTicks: 15_000n,
  priceSlot: 0n,
};

const render = (state: Parameters<typeof OrderBook>[0]["state"]) =>
  renderToStaticMarkup(createElement(OrderBook, { market, state }));

describe("order book panel", () => {
  it("shows asks above the spread and bids below, with depth", () => {
    const html = render({
      none: false,
      error: null,
      book: normaliseBook({
        bids: [
          [149.9, 10],
          [149.8, 5],
        ],
        asks: [
          [150.1, 4],
          [150.2, 6],
        ],
      }),
    });
    const order = ["150.20", "150.10", "Spread", "149.90", "149.80"].map((t) => html.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("Depth within 1%");
    // Every level is within 1% of the 150 mid: 600.4 + 901.2 + 1,499 + 749 = $3,749.6.
    expect(html).toContain("$3.7K");
  });

  it("marks Phoenix's book as for reference next to the simulated market", () => {
    const book = { ...normaliseBook({ bids: [[149.9, 10]], asks: [[150.1, 4]] }), reference: true };
    const html = render({ none: false, error: null, book });
    expect(html).toContain("Phoenix&#x27;s live SOL book");
    expect(html).toContain("fills don&#x27;t come from this book");
    const own = render({ none: false, error: null, book: { ...book, reference: false } });
    expect(own).toContain("trade against this book");
    expect(own).not.toContain("live SOL book");
  });

  it("explains a venue without a book and an unreachable one", () => {
    expect(render({ none: true, error: null, book: null })).toContain("has no order book");
    expect(render({ none: false, error: "HTTP 503", book: null })).toContain("reachable right now");
  });
});
