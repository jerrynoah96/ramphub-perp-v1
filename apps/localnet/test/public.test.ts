import { describe, expect, it } from "vitest";

import { DEFAULT_PUBLIC_LIMITS, publicGuard } from "../src/public.js";
import { HttpError, type GuardedRequest } from "../src/server.js";

const WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

function setup() {
  let now = 1_000_000;
  const guard = publicGuard(
    async (symbol) => (symbol === "SOL" ? 100 : undefined),
    DEFAULT_PUBLIC_LIMITS,
    () => now,
  );
  const call = (path: string, payload: Record<string, unknown>, ip = "1.1.1.1") => {
    const request: GuardedRequest = { method: "POST", path, payload, ip };
    return guard(request).then(
      () => request.payload,
      (error: unknown) => {
        if (!(error instanceof HttpError)) throw error;
        return { status: error.status, message: error.message };
      },
    );
  };
  return { call, advance: (ms: number) => (now += ms) };
}

describe("public demo limits", () => {
  it("clamps the faucet to test USDC only, with no SOL", async () => {
    const { call, advance } = setup();
    expect(await call("/fund", { wallet: WALLET, sol: 10, usdc: 50_000 })).toEqual({
      wallet: WALLET,
      usdc: 1_000,
    });
    advance(DEFAULT_PUBLIC_LIMITS.walletCooldownMs);
    expect(await call("/fund", { wallet: WALLET })).toEqual({ wallet: WALLET, usdc: 1_000 });
  });

  it("funds a wallet once per cooldown, and a caller a few times an hour", async () => {
    const { call, advance } = setup();
    await call("/fund", { wallet: WALLET });
    expect(await call("/fund", { wallet: WALLET })).toMatchObject({ status: 429 });
    advance(DEFAULT_PUBLIC_LIMITS.walletCooldownMs);
    expect(await call("/fund", { wallet: WALLET })).toMatchObject({ wallet: WALLET });

    for (let i = 2; i < DEFAULT_PUBLIC_LIMITS.fundsPerIpPerHour; i++) {
      await call("/fund", { wallet: `wallet-${i}` });
    }
    expect(await call("/fund", { wallet: "another" })).toMatchObject({
      status: 429,
      message: expect.stringMatching(/Too many test-fund requests/),
    });
    expect(await call("/fund", { wallet: "another" }, "2.2.2.2")).toMatchObject({
      wallet: "another",
    });
  });

  it("keeps prices set by hand near the live price", async () => {
    const { call } = setup();
    expect(await call("/price", { symbol: "SOL", usd: 95 })).toMatchObject({ usd: 95 });
    expect(await call("/price", { symbol: "SOL", usd: 10 })).toMatchObject({ status: 400 });
    expect(await call("/price", { symbol: "SOL", usd: 151 })).toMatchObject({ status: 400 });
    expect(await call("/path", { symbol: "SOL", prices: [99, 98, 300] })).toMatchObject({
      status: 400,
      message: expect.stringMatching(/prices\[2\]/),
    });
    expect(
      await call("/path", { symbol: "SOL", prices: Array.from({ length: 121 }, () => 100) }),
    ).toMatchObject({ status: 400 });
  });

  it("limits how often one caller moves prices", async () => {
    const { call, advance } = setup();
    for (let i = 0; i < DEFAULT_PUBLIC_LIMITS.movesPerIpPerMinute; i++) {
      await call("/price", { symbol: "SOL", usd: 100 });
    }
    expect(await call("/price", { symbol: "SOL", usd: 100 })).toMatchObject({ status: 429 });
    advance(60_000);
    expect(await call("/price", { symbol: "SOL", usd: 100 })).toMatchObject({ usd: 100 });
  });

  it("refuses the onboarding routes", async () => {
    const { call } = setup();
    expect(await call("/v1/exchange/build-register-ixs", {})).toMatchObject({ status: 404 });
  });
});
