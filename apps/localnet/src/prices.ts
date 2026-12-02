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

export function marketBySymbol<M extends { symbol: string }>(
  deployment: { markets: M[] },
  symbol: string,
): M {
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
  const fired = await executeCrossedFloors(
    rpc,
    deployment,
    admin,
    new Map([[market.address, mark]]),
  );
  return fired.map((f) => f.trader);
}

/**
 * Fire every native floor crossed by the given mark prices (ticks, by market
 * address), reading the traders of those markets in one request (the market
 * filter applies only when there is a single market).
 */
export async function executeCrossedFloors(
  rpc: Rpc<SolanaRpcApi>,
  deployment: Deployment,
  admin: KeyPairSigner,
  marks: Map<Address, bigint>,
): Promise<{ market: Address; trader: Address }[]> {
  const only = marks.size === 1 ? [...marks.keys()][0]! : null;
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
        ...(only
          ? [
              {
                memcmp: {
                  offset: BigInt(STUB_TRADER_MARKET_OFFSET),
                  bytes: only as never,
                  encoding: "base58" as const,
                },
              },
            ]
          : []),
      ],
    })
    .send();
  const fired: { market: Address; trader: Address }[] = [];
  for (const { pubkey, account } of traders) {
    const trader = decodeStubTrader(decodeBase64(account.data));
    const mark = marks.get(trader.market);
    if (mark === undefined || !stubFloorCrossed(trader, mark)) continue;
    await send(rpc, admin, [
      stubTriggerInstruction({
        caller: admin.address,
        market: trader.market,
        trader: pubkey,
        programId: deployment.programId,
      }),
    ]);
    fired.push({ market: trader.market, trader: pubkey });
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
  const [ticks] = await setPrices(rpc, deployment, admin, [{ market, usd }]);
  return ticks!;
}

/** Set several markets' mark prices in one transaction; returns their ticks. */
export async function setPrices(
  rpc: Rpc<SolanaRpcApi>,
  deployment: Deployment,
  admin: KeyPairSigner,
  entries: { market: DeployedMarket; usd: number }[],
): Promise<bigint[]> {
  const ticks = entries.map(({ market, usd }) => usdToTicks(usd, units(market)));
  await send(
    rpc,
    admin,
    entries.map(({ market }, i) =>
      stubSetPriceInstruction({
        admin: admin.address,
        market: market.address,
        markPrice: ticks[i]!,
        programId: deployment.programId,
      }),
    ),
  );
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
   * Follow a live price on every refresh (Phoenix's mark price in the CLI).
   * A market set by hand (`set`, `queuePath`) stays where it was put until
   * `follow` hands it back. Markets the source has no price for hold still.
   */
  live?: (symbols: string[]) => Promise<Map<string, number>>;
  /**
   * A market set by hand follows the live price again after this long (ms),
   * so a shared demo never stays stuck at someone's price. Default: never.
   */
  holdMs?: number;
}

export type PriceMode = "live" | "manual";

/** What the control API needs from a price feed (stub or Phoenix venue). */
export interface MarketFeed {
  prices(): Promise<Record<string, number>>;
  history(symbol: string, since?: number): HistorySample[];
  modes(): Record<string, PriceMode>;
  /** Hold `symbol` at `usd`; returns the native floors that fired, if known. */
  set(symbol: string, usd: number): Promise<string[]>;
  queuePath(symbol: string, prices: number[]): void;
  follow(symbol?: string): void;
  start(intervalMs?: number): void;
  stop(): void;
}

/** Standard normal sample (Box-Muller). */
function gaussian(): number {
  const u = 1 - Math.random();
  const v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export class PriceFeed implements MarketFeed {
  private readonly targets = new Map<string, number>();
  private readonly paths = new Map<string, number[]>();
  private readonly samples = new Map<string, HistorySample[]>();
  /** Markets moved by hand: not following the live price. */
  private readonly pinned = new Set<string>();
  /** When each pinned market was last moved by hand (ms). */
  private readonly pinnedAt = new Map<string, number>();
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
    this.pin(market.symbol);
    return this.exclusive(async () => {
      this.onEvent({ event: "price", symbol: market.symbol, usd });
      return this.publish(market, usd);
    });
  }

  /** Walk `symbol` through `prices`, one per tick. */
  queuePath(symbol: string, prices: number[]) {
    const market = marketBySymbol(this.deployment, symbol);
    this.paths.set(market.symbol, [...prices]);
    this.pin(market.symbol);
  }

  private pin(symbol: string) {
    this.pinned.add(symbol);
    this.pinnedAt.set(symbol, Date.now());
  }

  /** Hand back markets held longer than `holdMs` (none while a path plays). */
  private release(now = Date.now()) {
    const hold = this.options.holdMs;
    if (!hold || !this.options.live) return;
    for (const symbol of this.pinned) {
      if ((this.paths.get(symbol)?.length ?? 0) > 0) continue;
      if (now - (this.pinnedAt.get(symbol) ?? now) >= hold) this.follow(symbol);
    }
  }

  /** Hand `symbol` (every market if omitted) back to the live price. */
  follow(symbol?: string) {
    const symbols = symbol
      ? [marketBySymbol(this.deployment, symbol).symbol]
      : this.deployment.markets.map((m) => m.symbol);
    for (const s of symbols) {
      this.pinned.delete(s);
      this.pinnedAt.delete(s);
      this.paths.delete(s);
    }
  }

  /** Whether each market follows the live price or was set by hand. */
  modes(): Record<string, PriceMode> {
    const out: Record<string, PriceMode> = {};
    for (const market of this.deployment.markets) {
      out[market.symbol] = this.options.live && !this.pinned.has(market.symbol) ? "live" : "manual";
    }
    return out;
  }

  /** Current target prices in USD. */
  prices(): Promise<Record<string, number>> {
    return this.exclusive(async () => {
      const out: Record<string, number> = {};
      for (const market of this.deployment.markets) out[market.symbol] = await this.target(market);
      return out;
    });
  }

  async tick(): Promise<void> {
    this.release();
    // Fetch outside the queue so a slow source never delays a manual move.
    const following = this.deployment.markets
      .map((m) => m.symbol)
      .filter((s) => !this.pinned.has(s));
    const live =
      this.options.live && following.length > 0
        ? await this.options.live(following).catch(() => new Map<string, number>())
        : new Map<string, number>();
    return this.exclusive(async () => {
      const entries: { market: DeployedMarket; usd: number }[] = [];
      for (const market of this.deployment.markets) {
        const next = this.paths.get(market.symbol)?.shift();
        if (next !== undefined) this.onEvent({ event: "price", symbol: market.symbol, usd: next });
        // Pinned in the meantime: the live price no longer applies.
        const livePrice = this.pinned.has(market.symbol) ? undefined : live.get(market.symbol);
        let usd = next ?? livePrice ?? (await this.target(market));
        const noise = this.options.noiseBps ?? 0;
        if (next === undefined && livePrice === undefined && !this.options.live && noise > 0) {
          // A random walk at the market's tick precision.
          const step = (Number(market.tickSize) * 10 ** market.baseLotDecimals) / 1e6;
          usd = Math.max(
            step,
            Math.round((usd * (1 + (gaussian() * noise) / 10_000)) / step) * step,
          );
        }
        entries.push({ market, usd });
      }
      await this.publishAll(entries);
    });
  }

  /** Every market's price in one transaction, then one scan for crossed floors. */
  private async publishAll(entries: { market: DeployedMarket; usd: number }[]) {
    if (entries.length === 0) return;
    for (const { market, usd } of entries) this.targets.set(market.symbol, usd);
    const ticks = await setPrices(this.rpc, this.deployment, this.admin, entries);
    for (const { market, usd } of entries) this.record(market.symbol, usd);
    const fired = await executeCrossedFloors(
      this.rpc,
      this.deployment,
      this.admin,
      new Map(entries.map(({ market }, i) => [market.address, ticks[i]!])),
    );
    for (const { market, trader } of fired) {
      const symbol = this.deployment.markets.find((m) => m.address === market)?.symbol ?? "";
      this.onEvent({ event: "floor", symbol, trader });
    }
  }

  start(intervalMs = 2_000) {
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
