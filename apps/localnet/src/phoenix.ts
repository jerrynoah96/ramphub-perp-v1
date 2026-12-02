/**
 * The local Phoenix exchange: Phoenix's real mainnet programs on
 * `solana-test-validator`, set up by `phoenix-localnet snapshot`
 * (crates/phoenix-localnet) and kept in step with Phoenix's live market by
 * `phoenix-localnet mirror`, which this module feeds with live prices and
 * order books from Phoenix's WebSocket.
 *
 * A market moved by hand through the control API is held at that price, and
 * its whole live book is shifted with it, until it is handed back.
 */

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import {
  address,
  createKeyPairSignerFromBytes,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  partiallySignTransaction,
  type AccountMeta,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  findAddressLookupTablePda,
  getCreateLookupTableInstructionAsync,
  getExtendLookupTableInstruction,
} from "@solana-program/address-lookup-table";
import {
  PHOENIX_GLOBAL_CONFIG,
  decodeGlobalKeys,
  decodePerpMarkets,
  exchangeKeysFromView,
  venueLookupTableAddresses,
  type BuildRegisterIxsRequest,
  type BuildRegisterIxsResponse,
  type ExchangeKeysView,
  type RegisterIxInstruction,
  type SendRegisterIxsRequest,
  type SendRegisterIxsResponse,
} from "@ramphub-perp/sdk";

import type { Level, PhoenixLive } from "./phoenixLive.js";
import type { HistorySample, MarketFeed, PriceMode } from "./prices.js";
import { marketBySymbol } from "./prices.js";
import { send } from "./tx.js";
import { REPO_ROOT } from "./validator.js";

/** The Phoenix build of the program (scripts/test-integration.sh builds it). */
export const PHOENIX_PROGRAM_PATH = join(REPO_ROOT, "target/deploy/ramphub_perp.so");
/** Where the Phoenix, Ember, Hawkeye and Flight mainnet binaries are cached. */
export const PHOENIX_BPF_CACHE = join(REPO_ROOT, ".phoenix-bpf");
/** Levels per side copied from the live book (the mirror's limit). */
const LEVELS = 15;

export function phoenixTool(): string {
  for (const profile of ["release", "debug"]) {
    const path = join(REPO_ROOT, "target", profile, "phoenix-localnet");
    if (existsSync(path)) return path;
  }
  throw new Error(
    "phoenix-localnet is not built; run `cargo build --release -p ramphub-phoenix-localnet`",
  );
}

export interface MarketSettings {
  symbol: string;
  maxLeverage: number;
  maxSizeBaseLots: number;
  maintenanceBps: number;
}

/** Phoenix mainnet's first leverage tier and maintenance (2026-10-03). */
const MAINNET_SETTINGS: MarketSettings[] = [
  { symbol: "SOL", maxLeverage: 25, maxSizeBaseLots: 32_164_684, maintenanceBps: 5_000 },
  { symbol: "ETH", maxLeverage: 25, maxSizeBaseLots: 24_146_424, maintenanceBps: 5_000 },
  { symbol: "BTC", maxLeverage: 40, maxSizeBaseLots: 7_350_672, maintenanceBps: 5_000 },
];

/** Current settings from Phoenix's public markets view, else the saved ones. */
export async function mainnetMarketSettings(): Promise<MarketSettings[]> {
  try {
    const response = await fetch("https://perp-api.phoenix.trade/v1/view/exchange/markets", {
      signal: AbortSignal.timeout(5_000),
    });
    const views = (await response.json()) as {
      symbol: string;
      leverageTiers: { maxLeverage: number; maxSizeBaseLots: number }[];
      riskFactors: { maintenanceBps: number };
    }[];
    const live = MAINNET_SETTINGS.map((saved) => {
      const view = views.find((v) => v.symbol === saved.symbol);
      const tier = view?.leverageTiers[0];
      return view && tier
        ? {
            symbol: saved.symbol,
            maxLeverage: Math.floor(tier.maxLeverage),
            maxSizeBaseLots: tier.maxSizeBaseLots,
            maintenanceBps: view.riskFactors.maintenanceBps,
          }
        : saved;
    });
    return live;
  } catch {
    return MAINNET_SETTINGS;
  }
}

/** Build the exchange into `dir` (replacing it). Takes a few seconds. */
export async function snapshotPhoenix(dir: string, programPath = PHOENIX_PROGRAM_PATH) {
  if (!existsSync(programPath)) {
    throw new Error(`${programPath} is missing; build it with scripts/test-integration.sh`);
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dirname(dir), { recursive: true });
  const settingsPath = `${dir}.markets.json`;
  await writeFile(settingsPath, JSON.stringify(await mainnetMarketSettings()));
  const result = spawnSync(phoenixTool(), ["snapshot", dir, programPath, settingsPath], {
    env: {
      ...process.env,
      PHOENIX_MAINNET_BPF_PROGRAMS: "1",
      PHOENIX_MAINNET_BPF_PROGRAM_CACHE_DIR:
        process.env.PHOENIX_MAINNET_BPF_PROGRAM_CACHE_DIR ?? PHOENIX_BPF_CACHE,
    },
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`phoenix-localnet snapshot failed: ${(result.stderr || result.stdout).trim()}`);
  }
}

export interface PhoenixManifest {
  snapshotSlot: number;
  programId: string;
  admin: string;
  executor: string;
  onboarder: string;
  keys: Record<string, string>;
}

interface Fixture {
  addresses: {
    perpAssetMap: string;
    globalTraderIndex: string[];
    activeTraderBuffer: string[];
    emberState: string;
    emberVault: string;
  };
  mints: { name: string; pubkey: string; decimals: number }[];
  markets: { symbol: string; orderbook: string; spline: string; defaultTakerFeeMicro: number }[];
}

export interface PhoenixDeployedMarket {
  symbol: string;
  assetId: number;
  /** Orderbook account. */
  address: Address;
  spline: Address;
  tickSize: string;
  baseLotDecimals: number;
  maxLeverage: number;
  maintenanceFactorBps: number;
  takerFeePpm: number;
}

/** Everything a client needs to use the local Phoenix exchange. */
export interface PhoenixDeployment {
  cluster: "localnet";
  venue: "phoenix";
  rpcUrl: string;
  programId: Address;
  admin: Address;
  usdcMint: Address;
  usdcDecimals: number;
  maxPriceAgeSlots: string;
  /**
   * How a new policy's trader is onboarded on this gated exchange: `api`, as
   * on mainnet through Phoenix's builder onboarding API (played by the
   * control API at `onboardingApiUrl`), or `delegated` (the program's own
   * permission).
   */
  onboarding: "api" | "delegated";
  /** Base URL of the onboarding API (the control API here). */
  onboardingApiUrl: string | null;
  collateral: { usdcMint: Address; emberState: Address; emberVault: Address };
  /** Same shape as Phoenix's `/v1/view/exchange/keys`. */
  exchange: ExchangeKeysView;
  /** Address lookup table with every venue account (Phoenix transactions need it). */
  lookupTable: Address | null;
  markets: PhoenixDeployedMarket[];
}

export async function readManifest(dir: string): Promise<PhoenixManifest> {
  return JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as PhoenixManifest;
}

export async function loadKey(dir: string, seed: string): Promise<KeyPairSigner> {
  const bytes = JSON.parse(await readFile(join(dir, "keys", `${seed}.json`), "utf8")) as number[];
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
}

async function accountData(rpc: Rpc<SolanaRpcApi>, account: Address): Promise<Uint8Array> {
  const { value } = await rpc
    .getAccountInfo(account, { encoding: "base64", commitment: "confirmed" })
    .send();
  if (!value) throw new Error(`account ${account} not found`);
  return new Uint8Array(Buffer.from(value.data[0], "base64"));
}

/** Describe the running exchange; market settings are read from the chain. */
export async function phoenixDeployment(
  rpc: Rpc<SolanaRpcApi>,
  rpcUrl: string,
  dir: string,
): Promise<PhoenixDeployment> {
  const manifest = await readManifest(dir);
  const fixture = JSON.parse(await readFile(join(dir, "fixture.json"), "utf8")) as Fixture;
  const global = decodeGlobalKeys(await accountData(rpc, PHOENIX_GLOBAL_CONFIG));
  const onChain = decodePerpMarkets(await accountData(rpc, global.perpAssetMap));
  const usdc = fixture.mints.find((m) => m.name === "fakeUsdc");
  if (!usdc) throw new Error("fixture has no fake USDC mint");
  const markets = fixture.markets.map((m): PhoenixDeployedMarket => {
    const chain = onChain.find((c) => c.marketAccount === m.orderbook);
    if (!chain) throw new Error(`${m.symbol} is not on the local exchange`);
    return {
      symbol: m.symbol,
      assetId: chain.assetId,
      address: address(m.orderbook),
      spline: address(m.spline),
      tickSize: chain.tickSize.toString(),
      baseLotDecimals: chain.baseLotDecimals,
      maxLeverage: Number(chain.tier0MaxLeverage),
      maintenanceFactorBps: chain.maintenanceFactorBps,
      takerFeePpm: m.defaultTakerFeeMicro,
    };
  });
  return {
    cluster: "localnet",
    venue: "phoenix",
    rpcUrl,
    programId: address(manifest.programId),
    admin: address(manifest.admin),
    usdcMint: address(usdc.pubkey),
    usdcDecimals: usdc.decimals,
    maxPriceAgeSlots: "150",
    onboarding: "api",
    onboardingApiUrl: null,
    collateral: {
      usdcMint: address(usdc.pubkey),
      emberState: address(fixture.addresses.emberState),
      emberVault: address(fixture.addresses.emberVault),
    },
    lookupTable: null,
    exchange: {
      globalConfig: PHOENIX_GLOBAL_CONFIG,
      currentAuthorities: {
        riskAuthority: global.riskAuthority,
        marketAuthority: global.marketAuthority,
      },
      canonicalMint: global.canonicalMint,
      globalVault: global.globalVault,
      perpAssetMap: global.perpAssetMap,
      globalTraderIndex: fixture.addresses.globalTraderIndex,
      activeTraderBuffer: fixture.addresses.activeTraderBuffer,
      withdrawQueue: global.withdrawQueue,
    },
    markets,
  };
}

/**
 * Create the lookup table with every venue account, as `ramphub-admin
 * create-lookup-table` does on mainnet. Usable from the next slot.
 */
export async function createVenueLookupTable(
  rpc: Rpc<SolanaRpcApi>,
  admin: KeyPairSigner,
  deployment: PhoenixDeployment,
): Promise<Address> {
  const addresses = await venueLookupTableAddresses({
    exchange: exchangeKeysFromView(deployment.exchange),
    markets: deployment.markets.map((m) => ({ orderbook: m.address, spline: m.spline })),
    collateral: deployment.collateral,
    programId: deployment.programId,
  });
  // `recentSlot` must be in the SlotHashes sysvar, which only holds slots
  // produced since the validator warped: wait for a few.
  const start = await rpc.getSlot({ commitment: "confirmed" }).send();
  let recentSlot = start;
  for (let i = 0; i < 100 && recentSlot < start + 4n; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    recentSlot = await rpc.getSlot({ commitment: "confirmed" }).send();
  }
  recentSlot -= 1n;
  const [table] = await findAddressLookupTablePda({ authority: admin.address, recentSlot });
  const extend = (chunk: Address[]) =>
    getExtendLookupTableInstruction({
      address: table,
      authority: admin,
      payer: admin,
      addresses: chunk,
    });
  await send(rpc, admin, [
    await getCreateLookupTableInstructionAsync({ authority: admin, payer: admin, recentSlot }),
    extend(addresses.slice(0, 20)),
  ]);
  for (let i = 20; i < addresses.length; i += 25) {
    await send(rpc, admin, [extend(addresses.slice(i, i + 25))]);
  }
  return table;
}

const run = promisify(execFile);

/** Field by field (programs, data, every account and its role), in order. */
export function sameInstructions(
  sent: RegisterIxInstruction[],
  built: RegisterIxInstruction[],
): boolean {
  return (
    sent.length === built.length &&
    sent.every((ix, i) => {
      const want = built[i]!;
      return (
        ix.programId === want.programId &&
        ix.data.length === want.data.length &&
        ix.data.every((b, j) => b === want.data[j]) &&
        ix.keys.length === want.keys.length &&
        ix.keys.every(
          (k, j) =>
            k.pubkey === want.keys[j]!.pubkey &&
            k.isSigner === want.keys[j]!.isSigner &&
            k.isWritable === want.keys[j]!.isWritable,
        )
      );
    })
  );
}

/**
 * Phoenix's builder onboarding API, played locally: the same request and
 * response shapes, the same two instructions (from `phoenix-localnet
 * onboard-ixs`), and, like Phoenix's service, the onboarding key signs only a
 * transaction that carries exactly those instructions and the fee payer's
 * signature.
 */
export class LocalOnboardingApi {
  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly rpcUrl: string,
    private readonly dir: string,
    private readonly onboarder: KeyPairSigner,
  ) {}

  async build(request: BuildRegisterIxsRequest): Promise<BuildRegisterIxsResponse> {
    const { stdout } = await run(phoenixTool(), [
      "onboard-ixs",
      this.dir,
      this.rpcUrl,
      request.traderAuthority,
      request.txFeePayer,
      String(request.maxPositions ?? 32),
    ]);
    return JSON.parse(stdout) as BuildRegisterIxsResponse;
  }

  async send(request: SendRegisterIxsRequest): Promise<SendRegisterIxsResponse> {
    const built = await this.build(request);
    const transaction = getTransactionDecoder().decode(
      new Uint8Array(Buffer.from(request.transaction, "base64")),
    );
    const message = decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(transaction.messageBytes),
    );
    if (message.feePayer.address !== request.txFeePayer) {
      throw new Error("the transaction's fee payer is not txFeePayer");
    }
    if (!transaction.signatures[address(request.txFeePayer)]) {
      throw new Error("the fee payer has not signed");
    }
    const sent = (message.instructions as readonly Instruction[]).map((ix) => ({
      programId: ix.programAddress,
      data: [...(ix.data ?? [])],
      // AccountRole: 0 read-only, 1 writable, 2 read-only signer, 3 writable signer.
      keys: (ix.accounts ?? []).map((a: AccountMeta) => ({
        pubkey: a.address,
        isSigner: a.role >= 2,
        isWritable: a.role % 2 === 1,
      })),
    }));
    const same = sameInstructions(sent, built.instructions);
    if (!same) throw new Error("the transaction's instructions are not the ones this API built");
    const signed = await partiallySignTransaction([this.onboarder.keyPair], transaction);
    const wire = getBase64EncodedWireTransaction(signed);
    const signature = await this.rpc
      .sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" })
      .send();
    for (let i = 0; i < 150; i++) {
      const { value } = await this.rpc.getSignatureStatuses([signature]).send();
      const status = value[0];
      if (status?.err) throw new Error(`onboarding failed: ${JSON.stringify(status.err)}`);
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      ) {
        const { instructions: _instructions, ...rest } = built;
        return { signature, ...rest };
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    throw new Error(`onboarding ${signature} was not confirmed`);
  }
}

/** A market message for `phoenix-localnet mirror`. */
export interface MirrorMessage {
  symbol: string;
  mark: number;
  spot: number;
  bids: Level[];
  asks: Level[];
}

export type MirrorEvent =
  | { event: "ready" }
  | { event: "mirrored"; symbol: string; mark: number }
  | { event: "book"; symbol: string; bids: [number, number][]; asks: [number, number][] }
  | { event: "conditionalExecuted"; policy: string; index: number }
  | { event: "error"; symbol?: string; message: string };

/** The `phoenix-localnet mirror` child process. */
export class PhoenixMirror {
  private constructor(private readonly child: ChildProcess) {}

  static start(dir: string, rpcUrl: string, onEvent: (event: MirrorEvent) => void): PhoenixMirror {
    const child = spawn(phoenixTool(), ["mirror", dir, rpcUrl], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      try {
        onEvent(JSON.parse(line) as MirrorEvent);
      } catch {
        onEvent({ event: "error", message: line });
      }
    });
    createInterface({ input: child.stderr! }).on("line", (line) =>
      onEvent({ event: "error", message: line }),
    );
    child.on("exit", (code) =>
      onEvent({ event: "error", message: `phoenix-localnet mirror exited with ${code}` }),
    );
    return new PhoenixMirror(child);
  }

  send(message: MirrorMessage) {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  stop() {
    this.child.stdin?.end();
    this.child.kill();
  }
}

export interface Book {
  /** `[price USD, quantity]`, best first. */
  bids: Level[];
  asks: Level[];
}

function mid(bids: Level[], asks: Level[]): number | null {
  const bid = bids[0]?.[0];
  const ask = asks[0]?.[0];
  return bid !== undefined && ask !== undefined ? (bid + ask) / 2 : null;
}

/**
 * Prices for the local Phoenix exchange: every refresh sends each market's
 * live mark, oracle price and order book to the mirror, or, for a market
 * held by hand, that price with the live book shifted to it.
 */
export class PhoenixFeed implements MarketFeed {
  private readonly manual = new Map<string, number>();
  private readonly paths = new Map<string, number[]>();
  private readonly samples = new Map<string, HistorySample[]>();
  private readonly published = new Map<string, number>();
  private readonly books = new Map<string, Book>();
  /** When each market's unanswered message was sent (ms). */
  private readonly inflight = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deployment: PhoenixDeployment,
    private readonly live: PhoenixLive,
    private readonly mirror: Pick<PhoenixMirror, "send" | "stop">,
    private readonly options: { historyLimit?: number } = {},
  ) {}

  /** Feed the mirror's answers back in (book read-backs, acknowledgements). */
  onMirrorEvent(event: MirrorEvent) {
    if (event.event === "mirrored" || (event.event === "error" && event.symbol)) {
      this.inflight.delete(event.event === "mirrored" ? event.symbol : event.symbol!);
    }
    if (event.event === "book") {
      const market = this.deployment.markets.find((m) => m.symbol === event.symbol);
      if (!market) return;
      const lotsPerUnit = 10 ** market.baseLotDecimals;
      const usdPerTick =
        (Number(market.tickSize) * lotsPerUnit) / 10 ** this.deployment.usdcDecimals;
      const convert = (levels: [number, number][]): Level[] =>
        levels.map(([ticks, lots]) => [ticks * usdPerTick, lots / lotsPerUnit]);
      this.books.set(event.symbol, { bids: convert(event.bids), asks: convert(event.asks) });
    }
  }

  book(symbol: string): Book | undefined {
    return this.books.get(symbol);
  }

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

  async prices(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const { symbol } of this.deployment.markets) {
      const usd =
        this.published.get(symbol) ?? this.manual.get(symbol) ?? this.live.get(symbol)?.markPrice;
      if (usd !== undefined) out[symbol] = usd;
    }
    return out;
  }

  modes(): Record<string, PriceMode> {
    const out: Record<string, PriceMode> = {};
    for (const { symbol } of this.deployment.markets) {
      out[symbol] = this.manual.has(symbol) ? "manual" : "live";
    }
    return out;
  }

  async set(symbol: string, usd: number): Promise<string[]> {
    const market = marketBySymbol(this.deployment, symbol);
    this.paths.delete(market.symbol);
    this.manual.set(market.symbol, usd);
    this.inflight.delete(market.symbol);
    this.publish(market.symbol);
    return [];
  }

  queuePath(symbol: string, prices: number[]) {
    const market = marketBySymbol(this.deployment, symbol);
    this.paths.set(market.symbol, [...prices]);
  }

  follow(symbol?: string) {
    const symbols = symbol
      ? [marketBySymbol(this.deployment, symbol).symbol]
      : this.deployment.markets.map((m) => m.symbol);
    for (const s of symbols) {
      this.manual.delete(s);
      this.paths.delete(s);
    }
  }

  /** The message for `symbol` now, or `null` when nothing is known yet. */
  message(symbol: string): MirrorMessage | null {
    const live = this.live.get(symbol);
    const held = this.manual.get(symbol);
    const top = (levels: Level[]) => levels.slice(0, LEVELS);
    if (held === undefined) {
      if (!live) return null;
      return {
        symbol,
        mark: live.markPrice,
        spot: live.oraclePrice,
        bids: top(live.bids),
        asks: top(live.asks),
      };
    }
    const liveMid = live ? mid(live.bids, live.asks) : null;
    const shift = (levels: Level[]): Level[] =>
      liveMid === null
        ? []
        : top(levels)
            .map(([price, quantity]): Level => [price + held - liveMid, quantity])
            .filter(([price]) => price > 0);
    return {
      symbol,
      mark: held,
      spot: held,
      bids: shift(live?.bids ?? []),
      asks: shift(live?.asks ?? []),
    };
  }

  private publish(symbol: string) {
    const next = this.paths.get(symbol)?.shift();
    if (next !== undefined) this.manual.set(symbol, next);
    // One message per market at a time; a lost answer expires after 10 s.
    const sent = this.inflight.get(symbol);
    if (sent !== undefined && Date.now() - sent < 10_000) return;
    const message = this.message(symbol);
    if (!message) return;
    this.inflight.set(symbol, Date.now());
    this.mirror.send(message);
    this.published.set(symbol, message.mark);
    this.record(symbol, message.mark);
  }

  tick() {
    for (const { symbol } of this.deployment.markets) this.publish(symbol);
  }

  start(intervalMs = 2_000) {
    this.live.start();
    this.timer = setInterval(() => this.tick(), intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.live.stop();
    this.mirror.stop();
  }
}
