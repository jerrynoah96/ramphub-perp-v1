/**
 * Mark prices of the stub markets. The program rejects prices older than
 * `maxPriceAgeSlots`, so the feed re-publishes every market's price on a
 * timer, and after every change it fires any native floor the new price has
 * crossed, standing in for Phoenix's conditional-order executor.
 */

import {
  getBase58Decoder,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  ACCOUNT_DISCRIMINATORS,
  STUB_TRADER_MARKET_OFFSET,
  STUB_TRADER_SIZE,
  decodeStubMarket,
  decodeStubTrader,
  stubFloorCrossed,
  stubSetPriceInstruction,
  stubTriggerInstruction,
  ticksToUsd,
  usdToTicks,
  type StubMarket,
} from "@ramphub-perp/sdk";

import type { DeployedMarket, Deployment } from "./setup.js";
import { send } from "./tx.js";

const base58 = getBase58Decoder();

function decodeBase64(data: readonly [string, string]): Uint8Array {
  return new Uint8Array(Buffer.from(data[0], "base64"));
}

export async function readMarket(rpc: Rpc<SolanaRpcApi>, market: Address): Promise<StubMarket> {
  const { value } = await rpc
    .getAccountInfo(market, { encoding: "base64", commitment: "confirmed" })
    .send();
  if (!value) throw new Error(`stub market ${market} not found`);
  return decodeStubMarket(decodeBase64(value.data));
}

export function marketBySymbol(deployment: Deployment, symbol: string): DeployedMarket {
  const market = deployment.markets.find((m) => m.symbol.toUpperCase() === symbol.toUpperCase());
  if (!market) {
    throw new Error(
      `unknown market ${symbol}; known: ${deployment.markets.map((m) => m.symbol).join(", ")}`,
    );
  }
  return market;
}

const units = (market: DeployedMarket) => ({
  tickSize: BigInt(market.tickSize),
  baseLotDecimals: market.baseLotDecimals,
});

export async function priceUsd(rpc: Rpc<SolanaRpcApi>, market: DeployedMarket): Promise<number> {
  return ticksToUsd((await readMarket(rpc, market.address)).markPrice, units(market));
}

/** Fire every native floor of `market` that its mark price has crossed. */
export async function executeFloors(
  rpc: Rpc<SolanaRpcApi>,
  deployment: Deployment,
  admin: KeyPairSigner,
  market: DeployedMarket,
): Promise<Address[]> {
  const mark = (await readMarket(rpc, market.address)).markPrice;
  const traders = await rpc
    .getProgramAccounts(deployment.programId, {
      commitment: "confirmed",
      encoding: "base64",
      filters: [
        { dataSize: BigInt(STUB_TRADER_SIZE) },
        {
          memcmp: {
            offset: 0n,
            bytes: base58.decode(ACCOUNT_DISCRIMINATORS.stubTrader) as never,
            encoding: "base58",
          },
        },
        {
          memcmp: {
            offset: BigInt(STUB_TRADER_MARKET_OFFSET),
            bytes: market.address as never,
            encoding: "base58",
          },
        },
      ],
    })
    .send();
  const fired: Address[] = [];
  for (const { pubkey, account } of traders) {
    const trader = decodeStubTrader(decodeBase64(account.data));
    if (!stubFloorCrossed(trader, mark)) continue;
    await send(rpc, admin, [
      stubTriggerInstruction({
        caller: admin.address,
        market: market.address,
        trader: pubkey,
        programId: deployment.programId,
      }),
    ]);
    fired.push(pubkey);
  }
  return fired;
}

/** Set a market's mark price (in USD) at the current slot. */
export async function setPrice(
  rpc: Rpc<SolanaRpcApi>,
  deployment: Deployment,
  admin: KeyPairSigner,
  market: DeployedMarket,
  usd: number,
): Promise<bigint> {
  const ticks = usdToTicks(usd, units(market));
  await send(rpc, admin, [
    stubSetPriceInstruction({
      admin: admin.address,
      market: market.address,
      markPrice: ticks,
      programId: deployment.programId,
    }),
  ]);
  return ticks;
}

export type FeedEvent =
  | { event: "price"; symbol: string; usd: number }
  | { event: "floor"; symbol: string; trader: Address }
  | { event: "error"; message: string };

/**
 * Keeps every market's price fresh. Each market has a target price (read from
 * the chain at start); every tick publishes the next price of a queued path,
 * or the target again, then fires crossed floors. All writes go through one
 * queue, so a price set from the control API is never overwritten by a
 * refresh that read the old one.
 */
export interface HistorySample {
  /** Milliseconds since the epoch. */
  t: number;
  usd: number;
}

export interface FeedOptions {
  /**
   * Random walk on every refresh, as a standard deviation in basis points
   * (0 = prices only move when told to). Makes local charts look like a
   * live market; price moves from the API still land exactly.
   */
  noiseBps?: number;
  /** Samples kept per market (2 s apart: 10,800 = six hours). */
  historyLimit?: number;
  /**
   * With noise on, invent this much history (ms) before the first real
   * price so charts open with candles. Display only: these prices were never
   * on chain.
   */
  backfillMs?: number;
}

/** Standard normal sample (Box-Muller). */
function gaussian(): number {
  const u = 1 - Math.random();
  const v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export class PriceFeed {
  private readonly targets = new Map<string, number>();
  private readonly paths = new Map<string, number[]>();
  private readonly samples = new Map<string, HistorySample[]>();
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly deployment: Deployment,
    private readonly admin: KeyPairSigner,
    private readonly onEvent: (event: FeedEvent) => void = () => undefined,
    private readonly options: FeedOptions = {},
  ) {}

  /** Prices published for `symbol` since `since` (ms), oldest first. */
  history(symbol: string, since = 0): HistorySample[] {
    const market = marketBySymbol(this.deployment, symbol);
    return (this.samples.get(market.symbol) ?? []).filter((s) => s.t >= since);
  }

  private record(symbol: string, usd: number) {
    const list = this.samples.get(symbol) ?? [];
    list.push({ t: Date.now(), usd });
    const limit = this.options.historyLimit ?? 10_800;
    if (list.length > limit) list.splice(0, list.length - limit);
    this.samples.set(symbol, list);
  }

  /** Random-walk backwards from `usd` to fill `durationMs` before now. */
  private backfill(market: DeployedMarket, usd: number, durationMs: number, intervalMs: number) {
    const noise = this.options.noiseBps ?? 0;
    if (noise <= 0 || durationMs <= 0 || this.samples.get(market.symbol)?.length) return;
    const step = (Number(market.tickSize) * 10 ** market.baseLotDecimals) / 1e6;
    const count = Math.min(
      Math.floor(durationMs / intervalMs),
      this.options.historyLimit ?? 10_800,
    );
    const now = Date.now();
    const list: HistorySample[] = [];
    let price = usd;
    for (let i = count; i >= 1; i--) {
      price = Math.max(
        step,
        Math.round((price * (1 + (gaussian() * noise) / 10_000)) / step) * step,
      );
      list.push({ t: now - i * intervalMs, usd: price });
    }
    // Walked outward from now; reverse so the series ends next to `usd`.
    const prices = list.map((s) => s.usd).reverse();
    this.samples.set(
      market.symbol,
      list.map((s, i) => ({ t: s.t, usd: prices[i]! })),
    );
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async target(market: DeployedMarket): Promise<number> {
    let usd = this.targets.get(market.symbol);
    if (usd === undefined) {
      usd = await priceUsd(this.rpc, market);
      this.targets.set(market.symbol, usd);
    }
    return usd;
  }

  private async publish(market: DeployedMarket, usd: number): Promise<Address[]> {
    this.targets.set(market.symbol, usd);
    await setPrice(this.rpc, this.deployment, this.admin, market, usd);
    this.record(market.symbol, usd);
    const fired = await executeFloors(this.rpc, this.deployment, this.admin, market);
    for (const trader of fired) this.onEvent({ event: "floor", symbol: market.symbol, trader });
    return fired;
  }

  /** Move `symbol` to `usd` now; returns the native floors that fired. */
  set(symbol: string, usd: number): Promise<Address[]> {
    const market = marketBySymbol(this.deployment, symbol);
    this.paths.delete(market.symbol);
    return this.exclusive(async () => {
      this.onEvent({ event: "price", symbol: market.symbol, usd });
      return this.publish(market, usd);
    });
  }

  /** Walk `symbol` through `prices`, one per tick. */
  queuePath(symbol: string, prices: number[]) {
    const market = marketBySymbol(this.deployment, symbol);
    this.paths.set(market.symbol, [...prices]);
  }

  /** Current target prices in USD. */
  prices(): Promise<Record<string, number>> {
    return this.exclusive(async () => {
      const out: Record<string, number> = {};
      for (const market of this.deployment.markets) out[market.symbol] = await this.target(market);
      return out;
    });
  }

  tick(): Promise<void> {
    return this.exclusive(async () => {
      for (const market of this.deployment.markets) {
        const next = this.paths.get(market.symbol)?.shift();
        if (next !== undefined) this.onEvent({ event: "price", symbol: market.symbol, usd: next });
        let usd = next ?? (await this.target(market));
        const noise = this.options.noiseBps ?? 0;
        if (next === undefined && noise > 0) {
          // A random walk at the market's tick precision.
          const step = (Number(market.tickSize) * 10 ** market.baseLotDecimals) / 1e6;
          usd = Math.max(
            step,
            Math.round((usd * (1 + (gaussian() * noise) / 10_000)) / step) * step,
          );
        }
        await this.publish(market, usd);
      }
    });
  }

  start(intervalMs = 2_000) {
    const backfillMs = this.options.backfillMs ?? 0;
    if (backfillMs > 0) {
      void this.exclusive(async () => {
        for (const market of this.deployment.markets) {
          this.backfill(market, await this.target(market), backfillMs, intervalMs);
        }
      }).catch((error: unknown) =>
        this.onEvent({ event: "error", message: (error as Error).message }),
      );
    }
    const loop = () =>
      this.tick().catch((error: unknown) =>
        this.onEvent({ event: "error", message: (error as Error).message }),
      );
    this.timer = setInterval(loop, intervalMs);
    void loop();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
