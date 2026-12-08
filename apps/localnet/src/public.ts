/**
 * Limits for the control API when it is served publicly, for the devnet demo
 * (D-058). Everything it guards is play money on the simulated venue, but SOL
 * on devnet is scarce and one visitor's price moves are everyone's, so:
 *
 * - the faucet mints at most `maxUsdc` test USDC per request, once per
 *   wallet per `walletCooldownMs`, and at most `fundsPerIpPerHour` per caller.
 *   It sends no SOL (`maxSol` 0): visitors get devnet SOL from Solana's
 *   faucet, so the operator's SOL only pays for the price feed (D-065);
 * - a price set by hand stays within `priceBand` of the market's live price,
 *   and each caller moves prices at most `movesPerIpPerMinute` times;
 * - a price path has at most `maxPathLength` prices, each within the band;
 * - Phoenix's onboarding routes are refused (the simulated venue has none).
 */

import { HttpError, type GuardedRequest } from "./server.js";

export interface PublicLimits {
  maxSol: number;
  maxUsdc: number;
  walletCooldownMs: number;
  fundsPerIpPerHour: number;
  /** A price by hand must be within [live / band, live * band]. */
  priceBand: number;
  movesPerIpPerMinute: number;
  maxPathLength: number;
}

export const DEFAULT_PUBLIC_LIMITS: PublicLimits = {
  maxSol: 0,
  maxUsdc: 1_000,
  walletCooldownMs: 10 * 60_000,
  fundsPerIpPerHour: 5,
  priceBand: 1.5,
  movesPerIpPerMinute: 20,
  maxPathLength: 120,
};

/** Counts events per key over a sliding window. */
class Window {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly ms: number) {}

  /** Records a hit for `key` unless it already has `max` in the window. */
  take(key: string, max: number, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.ms);
    if (recent.length >= max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    // Forget idle keys now and then, so the map stays small.
    if (this.hits.size > 10_000) {
      for (const [k, list] of this.hits) {
        if (list.every((t) => now - t >= this.ms)) this.hits.delete(k);
      }
    }
    return true;
  }
}

const number = (value: unknown) => (typeof value === "string" ? Number(value) : value);

/**
 * The guard for `startControlServer`. `livePrice` is the market's current
 * reference price in USD (what the feed last published for it).
 */
export function publicGuard(
  livePrice: (symbol: string) => Promise<number | undefined>,
  limits: PublicLimits = DEFAULT_PUBLIC_LIMITS,
  clock: () => number = Date.now,
) {
  const wallets = new Window(limits.walletCooldownMs);
  const funds = new Window(60 * 60_000);
  const moves = new Window(60_000);

  const inBand = async (symbol: unknown, usd: unknown, name: string) => {
    const price = number(usd);
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return;
    const reference = await livePrice(String(symbol));
    if (reference === undefined) return;
    const low = reference / limits.priceBand;
    const high = reference * limits.priceBand;
    if (price < low || price > high) {
      throw new HttpError(
        400,
        `${name} must be between ${low.toFixed(2)} and ${high.toFixed(2)} on the public demo`,
      );
    }
  };

  return async ({ method, path, payload, ip }: GuardedRequest): Promise<void> => {
    if (method !== "POST") return;
    const now = clock();
    if (path.startsWith("/v1/")) throw new HttpError(404, "not available on the public demo");
    if (path === "/fund") {
      // Clamp rather than refuse: the app asks for local-cluster amounts.
      const sol = number(payload.sol);
      const usdc = number(payload.usdc);
      payload.sol =
        typeof sol === "number" && sol >= 0 ? Math.min(sol, limits.maxSol) : limits.maxSol;
      payload.usdc =
        typeof usdc === "number" && usdc >= 0 ? Math.min(usdc, limits.maxUsdc) : limits.maxUsdc;
      // No SOL means no `sol` at all: the route rejects 0, and the hosted
      // control API reads a missing amount as none (cli.ts `serve`).
      if (payload.sol === 0) delete payload.sol;
      if (payload.usdc === 0) delete payload.usdc;
      const wallet = String(payload.wallet);
      if (!funds.take(ip, limits.fundsPerIpPerHour, now)) {
        throw new HttpError(429, "Too many test-fund requests from here. Try again in an hour.");
      }
      if (!wallets.take(wallet, 1, now)) {
        throw new HttpError(
          429,
          `This wallet was funded in the last ${Math.round(limits.walletCooldownMs / 60_000)} minutes. Try again later.`,
        );
      }
      return;
    }
    if (path === "/price" || path === "/path") {
      if (!moves.take(ip, limits.movesPerIpPerMinute, now)) {
        throw new HttpError(429, "Too many price moves from here. Wait a minute.");
      }
      if (path === "/price") return inBand(payload.symbol, payload.usd, "usd");
      const prices = payload.prices;
      if (Array.isArray(prices)) {
        if (prices.length > limits.maxPathLength) {
          throw new HttpError(400, `a path has at most ${limits.maxPathLength} prices`);
        }
        for (const [i, p] of prices.entries()) await inBand(payload.symbol, p, `prices[${i}]`);
      }
    }
  };
}
