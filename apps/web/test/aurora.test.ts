import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SOLANA_USDC_ASSET,
  fetchDeposit,
  quoteRequest,
  sourceTokens,
  statusText,
  toUnits,
  validRefundAddress,
  type AuroraToken,
} from "@/lib/aurora";

const token = (blockchain: string, symbol: string, decimals = 6): AuroraToken => ({
  assetId: `nep141:${blockchain}-${symbol}`,
  blockchain,
  symbol,
  decimals,
});

describe("aurora deposits", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("offers stablecoins first and each symbol once", () => {
    const tokens = [
      token("eth", "ETH", 18),
      token("eth", "PEPE", 18),
      token("eth", "USDT"),
      token("eth", "USDC"),
      token("eth", "USDC"),
      token("base", "USDC"),
    ];
    expect(sourceTokens(tokens, "eth").map((t) => t.symbol)).toEqual(["USDC", "USDT", "ETH"]);
  });

  it("converts typed amounts to the token's smallest unit exactly", () => {
    expect(toUnits("25", 6)).toBe(25_000_000n);
    expect(toUnits("1,000.5", 6)).toBe(1_000_500_000n);
    expect(toUnits("0.000000000000000001", 18)).toBe(1n);
    expect(toUnits("0.0000001", 6)).toBeNull();
    expect(toUnits("0", 6)).toBeNull();
    expect(toUnits("abc", 6)).toBeNull();
  });

  it("checks refund addresses by chain", () => {
    expect(validRefundAddress("base", "0x1111111111111111111111111111111111111111")).toBe(true);
    expect(validRefundAddress("base", "0x123")).toBe(false);
    expect(validRefundAddress("tron", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t")).toBe(true);
    expect(validRefundAddress("tron", "0x1111111111111111111111111111111111111111")).toBe(false);
    expect(validRefundAddress("btc", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq")).toBe(true);
    expect(validRefundAddress("btc", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM")).toBe(false);
  });

  it("asks for USDC on Solana, to the user's wallet, refunds on the source chain", () => {
    const request = quoteRequest({
      origin: token("base", "USDC"),
      amount: 25_000_000n,
      recipient: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
      refundTo: " 0x1111111111111111111111111111111111111111 ",
      dry: false,
      now: new Date("2026-11-09T12:00:00Z"),
    });
    expect(request).toMatchObject({
      dry: false,
      swapType: "EXACT_INPUT",
      originAsset: "nep141:base-USDC",
      destinationAsset: SOLANA_USDC_ASSET,
      amount: "25000000",
      recipient: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
      recipientType: "DESTINATION_CHAIN",
      refundTo: "0x1111111111111111111111111111111111111111",
      refundType: "ORIGIN_CHAIN",
      deadline: "2026-11-09T13:00:00.000Z",
    });
  });

  it("describes every status in plain words and knows when it's over", () => {
    expect(statusText(null)).toMatchObject({ done: false });
    expect(statusText("SUCCESS", "24.99")).toEqual({
      text: "Done: 24.99 USDC arrived in your Solana wallet.",
      done: true,
      ok: true,
    });
    expect(statusText("REFUNDED")).toMatchObject({ done: true, ok: false });
    expect(statusText("PROCESSING").text).toMatch(/Converting/);
  });

  it("finds a deposit under the wallet or the refund address", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      const body = url.includes("walletAddress=0xrefund")
        ? [{ depositAddress: "0xABC", status: "PROCESSING" }]
        : [];
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const record = await fetchDeposit("key", ["SoLwallet", "0xrefund"], "0xabc");
    expect(record?.status).toBe("PROCESSING");
    expect(calls).toHaveLength(2);
  });
});
