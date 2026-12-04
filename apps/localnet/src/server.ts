/**
 * Control API for development, demos and browser tests: the deployment, a
 * faucet, the markets' prices (following Phoenix's live price unless set by
 * hand) and, for the local Phoenix exchange, Phoenix's builder onboarding API
 * (`/v1/exchange/build-register-ixs`, `send-register-ixs`). Listens on
 * 127.0.0.1 for the local cluster; the devnet demo (D-058) serves it publicly
 * behind `guard` (`public.ts`). It exists only for the simulated venue and
 * the local exchange; nothing on mainnet has an equivalent.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { address, type Address } from "@solana/kit";
import type {
  BuildRegisterIxsRequest,
  BuildRegisterIxsResponse,
  SendRegisterIxsRequest,
  SendRegisterIxsResponse,
} from "@ramphub-perp/sdk";

import { marketBySymbol, type MarketFeed } from "./prices.js";

export interface ControlContext {
  /** Served as is by `GET /deployment`; its markets name the symbols. */
  deployment: { markets: { symbol: string }[] };
  feed: MarketFeed;
  /** Send SOL and test USDC to a wallet. */
  fund(wallet: Address, amounts: { sol?: number; usdc?: number }): Promise<unknown>;
  /** The market's resting orders as the local exchange holds them, if any. */
  book?(symbol: string): unknown;
  /** Phoenix's builder onboarding API, played by the local exchange. */
  onboarding?: {
    build(request: BuildRegisterIxsRequest): Promise<BuildRegisterIxsResponse>;
    send(request: SendRegisterIxsRequest): Promise<SendRegisterIxsResponse>;
  };
  /**
   * Checked before every request; throws `HttpError` to refuse one and may
   * adjust the payload (the public demo's limits).
   */
  guard?(request: GuardedRequest): void | Promise<void>;
}

export interface GuardedRequest {
  method: string;
  path: string;
  payload: Record<string, unknown>;
  /** The caller's address (the proxy's `x-forwarded-for` when trusted). */
  ip: string;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

function positiveNumber(value: unknown, name: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
    throw new HttpError(400, `${name} must be a positive number`);
  }
  return n;
}

function respond(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, {
    "content-type": "application/json",
    // The dev frontend runs on another localhost port.
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  response.end(JSON.stringify(payload));
}

export async function handle(
  context: ControlContext,
  method: string,
  path: string,
  payload: Record<string, unknown>,
  query: URLSearchParams = new URLSearchParams(),
): Promise<unknown> {
  const { deployment, feed } = context;
  if (method === "GET" && path === "/deployment") return deployment;
  if (method === "GET" && path === "/prices") return feed.prices();
  if (method === "GET" && path === "/modes") return feed.modes();
  if (method === "GET" && path === "/book") {
    const market = marketBySymbol(deployment, String(query.get("symbol") ?? ""));
    if (!context.book) throw new HttpError(404, "this venue has no order book");
    return context.book(market.symbol) ?? { bids: [], asks: [] };
  }
  if (method === "POST" && path.startsWith("/v1/exchange/")) {
    if (!context.onboarding) throw new HttpError(404, "this venue has no onboarding API");
    const string = (value: unknown, name: string) => {
      if (typeof value !== "string" || value === "")
        throw new HttpError(400, `${name} is required`);
      return value;
    };
    const maxPositions =
      payload.maxPositions === undefined ? undefined : Number(payload.maxPositions);
    if (
      maxPositions !== undefined &&
      !(Number.isInteger(maxPositions) && maxPositions >= 32 && maxPositions <= 128)
    ) {
      throw new HttpError(400, "maxPositions must be 32 to 128");
    }
    const base = {
      traderAuthority: string(payload.traderAuthority, "traderAuthority"),
      txFeePayer: string(payload.txFeePayer, "txFeePayer"),
      ...(maxPositions === undefined ? {} : { maxPositions }),
    };
    if (path === "/v1/exchange/build-register-ixs") return context.onboarding.build(base);
    if (path === "/v1/exchange/send-register-ixs") {
      return context.onboarding.send({
        ...base,
        transaction: string(payload.transaction, "transaction"),
      });
    }
  }
  if (method === "POST" && path === "/live") {
    const symbol =
      payload.symbol === undefined
        ? undefined
        : marketBySymbol(deployment, String(payload.symbol)).symbol;
    feed.follow(symbol);
    return feed.modes();
  }
  if (method === "GET" && path === "/history") {
    const symbol = String(query.get("symbol") ?? "");
    const since = Number(query.get("since") ?? 0);
    return feed.history(symbol, Number.isFinite(since) ? since : 0);
  }
  if (method === "POST" && path === "/fund") {
    let wallet;
    try {
      wallet = address(String(payload.wallet));
    } catch {
      throw new HttpError(400, "wallet must be a Solana address");
    }
    return context.fund(wallet, {
      ...(payload.sol === undefined ? {} : { sol: positiveNumber(payload.sol, "sol") }),
      ...(payload.usdc === undefined ? {} : { usdc: positiveNumber(payload.usdc, "usdc") }),
    });
  }
  if (method === "POST" && path === "/price") {
    const market = marketBySymbol(deployment, String(payload.symbol));
    const usd = positiveNumber(payload.usd, "usd");
    const floors = await feed.set(market.symbol, usd);
    return { symbol: market.symbol, usd, floorsExecuted: floors };
  }
  if (method === "POST" && path === "/path") {
    const market = marketBySymbol(deployment, String(payload.symbol));
    if (!Array.isArray(payload.prices) || payload.prices.length === 0) {
      throw new HttpError(400, "prices must be a non-empty array");
    }
    const prices = payload.prices.map((p, i) => positiveNumber(p, `prices[${i}]`));
    feed.queuePath(market.symbol, prices);
    return { symbol: market.symbol, queued: prices.length };
  }
  throw new HttpError(404, `no route ${method} ${path}`);
}

export interface ServerOptions {
  /** Default 127.0.0.1; the public demo listens on 0.0.0.0. */
  host?: string;
  /** Behind a proxy that sets `x-forwarded-for` (the public demo). */
  trustProxy?: boolean;
}

/**
 * The caller's address for the public limits. Behind the demo's proxy it is
 * the last `x-forwarded-for` entry, the one the proxy appended: the caller
 * can put anything in the entries before it, so trusting the first one let
 * every request claim a fresh address and skip the per-caller limits.
 */
export function callerIp(
  headers: IncomingMessage["headers"],
  remoteAddress: string | undefined,
  trustProxy: boolean,
): string {
  const forwarded = headers["x-forwarded-for"];
  const all = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",");
  const last = all.at(-1)?.trim();
  return (trustProxy && last) || remoteAddress || "unknown";
}

export function startControlServer(
  context: ControlContext,
  port: number,
  options: ServerOptions = {},
): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.method === "OPTIONS") return respond(response, 204, null);
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    body(request)
      .then(async (payload) => {
        if (method === "GET" && url.pathname === "/health") return { ok: true };
        await context.guard?.({
          method,
          path: url.pathname,
          payload,
          ip: callerIp(request.headers, request.socket.remoteAddress, Boolean(options.trustProxy)),
        });
        return handle(context, method, url.pathname, payload, url.searchParams);
      })
      .then((result) => respond(response, 200, result))
      .catch((error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        respond(response, status, { error: (error as Error).message });
      });
  });
  return new Promise((resolve) =>
    server.listen(port, options.host ?? "127.0.0.1", () => resolve(server)),
  );
}
