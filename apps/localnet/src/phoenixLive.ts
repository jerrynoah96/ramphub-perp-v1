/**
 * Phoenix's live market over its public WebSocket (perp-api.phoenix.trade):
 * mark and oracle prices (`marketStatsV2`) and each order book
 * (`orderbook`). Message shapes follow the Rise SDK's `ws.rs` types.
 * Reconnects with backoff; the latest state per market is kept in memory.
 */

export const PHOENIX_WS_URL = "wss://perp-api.phoenix.trade/v1/ws";

export type Level = [price: number, quantity: number];

export interface LiveMarket {
  symbol: string;
  markPrice: number;
  oraclePrice: number;
  /** Phoenix's current hourly funding rate, in percent. */
  fundingRatePct: number;
  bids: Level[];
  asks: Level[];
  /** Milliseconds since the epoch of the last update of any part. */
  at: number;
}

interface StatsMessage {
  channel: "marketStatsV2";
  stats: {
    symbol: string;
    markPrice: number;
    oraclePrice: number;
    currentFundingRate: number;
  }[];
}

interface BookMessage {
  channel: "orderbook";
  symbol: string;
  orderbook: { bids: Level[]; asks: Level[] };
}

export type LiveEvent = { event: "liveConnected" } | { event: "liveDisconnected"; reason: string };

export class PhoenixLive {
  private readonly markets = new Map<string, Partial<LiveMarket>>();
  private socket: WebSocket | null = null;
  private stopped = false;
  private retry = 1_000;

  constructor(
    private readonly symbols: string[],
    private readonly onEvent: (event: LiveEvent) => void = () => undefined,
    private readonly url = PHOENIX_WS_URL,
  ) {}

  /** The latest complete state of `symbol`, if any. */
  get(symbol: string): LiveMarket | undefined {
    const m = this.markets.get(symbol);
    if (!m?.markPrice || !m.oraclePrice || !m.bids || !m.asks) return undefined;
    return m as LiveMarket;
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.socket?.close();
  }

  private connect() {
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      this.retry = 1_000;
      this.onEvent({ event: "liveConnected" });
      const subscribe = (subscription: unknown) =>
        socket.send(JSON.stringify({ type: "subscribe", subscription }));
      subscribe({ channel: "marketStatsV2", symbols: this.symbols });
      for (const symbol of this.symbols) subscribe({ channel: "orderbook", symbol });
    };
    socket.onmessage = (event) => this.handle(String(event.data));
    socket.onclose = () => {
      if (this.stopped) return;
      this.onEvent({ event: "liveDisconnected", reason: "closed" });
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 30_000);
    };
    // Closing a failing connection reports the error again (Node's undici),
    // so detach first; `onclose` then reconnects.
    socket.onerror = () => {
      socket.onerror = null;
      socket.close();
    };
  }

  private update(symbol: string, patch: Partial<LiveMarket>) {
    if (!this.symbols.includes(symbol)) return;
    this.markets.set(symbol, { ...this.markets.get(symbol), ...patch, symbol, at: Date.now() });
  }

  /** Apply one raw WebSocket message (exposed for tests). */
  handle(text: string) {
    let message: StatsMessage | BookMessage | { channel?: string };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    if (message.channel === "marketStatsV2") {
      for (const s of (message as StatsMessage).stats ?? []) {
        this.update(s.symbol, {
          markPrice: s.markPrice,
          oraclePrice: s.oraclePrice,
          fundingRatePct: s.currentFundingRate,
        });
      }
    } else if (message.channel === "orderbook") {
      const book = message as BookMessage;
      this.update(book.symbol, { bids: book.orderbook.bids, asks: book.orderbook.asks });
    }
  }
}
