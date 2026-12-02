/**
 * Local demo: four trades with the same money on the local Phoenix exchange
 * (`scripts/dev-local.sh`), to compare a normal trade with a curve.
 *
 *   1. falls to the stop, no marks (a normal 5x trade);
 *   2. falls to the stop, stepping down at -3% (3x) and -6% (2x);
 *   3. rises to the take-profit, no marks;
 *   4. rises to the take-profit, stepping up at +3% (7x) and +6% (9x).
 *
 * Each trade has its own wallet funded by the local control API, is
 * onboarded and opened like a user's, and is stepped by the running crank.
 * Prices are held through the control API in 1% steps; the stop and the
 * take-profit execute natively. Every trade is then closed and the USDC that
 * came back is reported. Local cluster only.
 *
 *   pnpm --filter @ramphub-perp/admin exec tsx src/compare.ts [--usd 1000]
 */

import { parseArgs } from "node:util";

import {
  createSolanaRpc,
  fetchAddressesForLookupTables,
  generateKeyPairSigner,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { validate, type CurveParams } from "@ramphub-perp/curve-math";
import {
  Onboarding,
  PolicyStatus,
  TransactionFailed,
  associatedTokenAddress,
  chooseChildSubaccount,
  closePolicyInstruction,
  computeUnitLimit,
  createPolicyInstruction,
  decodePolicy,
  estimateEquity,
  exchangeKeysFromView,
  findPolicyAddresses,
  findPolicyVenueAddresses,
  onboardThroughApi,
  perpMarketSlots,
  previewStep,
  rebalanceDue,
  sendInstructions,
  splineAddress,
  venueParams,
  venueTail,
  withdrawTipsInstruction,
  type CurveSettings,
  type ExchangeKeysView,
  type PhoenixMarket,
  type Policy,
  type VenueAccounts,
} from "@ramphub-perp/sdk";
import { readFile } from "node:fs/promises";

import { loadCluster } from "./cluster.js";

const SYMBOL = "SOL";
const START = 500; // 5x
const TIP_LAMPORTS = 5_000n;
const TIP_DEPOSIT = 1_000_000n;
const SLIPPAGE_BPS = 100;

interface Spec {
  name: string;
  /** Up or down marks as (percent from entry, multiplier). */
  marks: [number, number][];
  direction: -1 | 1;
}

const SPECS: Spec[] = [
  { name: "Stop, no marks", marks: [], direction: -1 },
  {
    name: "Stop, steps down",
    marks: [
      [-3, 300],
      [-6, 200],
    ],
    direction: -1,
  },
  { name: "Take-profit, no marks", marks: [], direction: 1 },
  {
    name: "Take-profit, steps up",
    marks: [
      [3, 700],
      [6, 900],
    ],
    direction: 1,
  },
];

const { values } = parseArgs({
  options: {
    config: { type: "string", default: ".localnet/cluster.json" },
    control: { type: "string", default: "http://127.0.0.1:8788" },
    usd: { type: "string", default: "1000" },
  },
});

const cluster = await loadCluster(values.config!);
if (cluster.file.cluster !== "localnet") throw new Error("compare runs on the local cluster only");
const collateral = cluster.collateral!;
const rpc: Rpc<SolanaRpcApi> = createSolanaRpc(cluster.file.rpcUrl);
const exchange = exchangeKeysFromView(
  JSON.parse(await readFile(cluster.file.phoenixExchangeKeys, "utf8")) as ExchangeKeysView,
);
const lookupTables = cluster.lookupTable
  ? await fetchAddressesForLookupTables([cluster.lookupTable], rpc)
  : {};
const usd = Number(values.usd);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function control(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(`${values.control}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${path}: ${JSON.stringify(json)}`);
  return json;
}

async function account(key: Address): Promise<Uint8Array | null> {
  const { value } = await rpc
    .getAccountInfo(key, { encoding: "base64", commitment: "confirmed" })
    .send();
  return value ? new Uint8Array(Buffer.from(value.data[0], "base64")) : null;
}

async function usdcBalance(tokenAccount: Address): Promise<number> {
  try {
    const { value } = await rpc
      .getTokenAccountBalance(tokenAccount, { commitment: "confirmed" })
      .send();
    return Number(value.uiAmountString ?? 0);
  } catch {
    return 0;
  }
}

async function market(): Promise<PhoenixMarket> {
  const map = await account(exchange.perpAssetMap);
  const found = perpMarketSlots(map!).find((m) => m.market.symbol === SYMBOL);
  if (!found) throw new Error(`no ${SYMBOL} market`);
  return found.market;
}

/** Hold the market at `price` and wait until the mark shows it. */
async function setPrice(price: number, usdPerTick: number) {
  await control("/price", { symbol: SYMBOL, usd: price });
  const want = BigInt(Math.round(price / usdPerTick));
  for (let i = 0; i < 40; i++) {
    const m = await market();
    const off = m.markPriceTicks > want ? m.markPriceTicks - want : want - m.markPriceTicks;
    if (off * 1000n <= want) return m;
    await sleep(500);
  }
  return market();
}

interface Trade {
  spec: Spec;
  owner: KeyPairSigner;
  ownerUsdc: Address;
  policyKey: Address;
  authority: Address;
  tipVault: Address;
  venue: (funding: boolean) => Promise<VenueAccounts>;
  log: { price: number; leverage: string; equity: number; event: string }[];
  startUsdc: number;
}

function settings(params: CurveParams): CurveSettings {
  return {
    side: 0,
    startMultiplier: params.startMultiplier,
    stopPrice: params.stopPrice,
    takeProfitPrice: params.takeProfitPrice,
    checkpoints: params.checkpoints.map((c) => ({ price: c.price, multiplier: c.multiplier })),
    recoveryBufferBps: params.recoveryBufferBps,
    bandBps: params.bandBps,
    safetyMarginBps: params.safetyMarginBps,
    pullback: null,
  };
}

async function open(spec: Spec, m: PhoenixMarket, index: number): Promise<Trade> {
  const entry = m.markPriceTicks;
  const at = (pct: number) => (entry * BigInt(Math.round((100 + pct) * 100))) / 10_000n;
  const params: CurveParams = {
    side: "long",
    entryPrice: entry,
    startMultiplier: START,
    stopPrice: at(-10),
    takeProfitPrice: at(10),
    checkpoints: spec.marks.map(([pct, multiplier]) => ({ price: at(pct), multiplier })),
    recoveryBufferBps: 50,
    bandBps: 0,
    safetyMarginBps: 200,
    pullback: null,
  };
  const checked = validate(params, {
    maxMultiplier: Number(m.tier0MaxLeverage) * 100,
    maintenanceFactorBps: m.maintenanceFactorBps,
  });
  if (!checked.ok) throw new Error(`${spec.name}: curve rejected (${checked.error.name})`);

  const owner = await generateKeyPairSigner();
  await control("/fund", { wallet: owner.address, sol: 2, usdc: usd });
  const ownerUsdc = await associatedTokenAddress(owner.address, collateral.usdcMint);
  for (let i = 0; i < 40 && (await usdcBalance(ownerUsdc)) < usd; i++) await sleep(500);
  const startUsdc = await usdcBalance(ownerUsdc);

  const policyId = BigInt(Date.now()) * 10n + BigInt(index);
  const keys = await findPolicyAddresses(owner.address, policyId, cluster.programId);
  const childSubaccount = await chooseChildSubaccount(
    keys.authority,
    async (address) => (await account(address)) !== null,
  );
  const traders = await findPolicyVenueAddresses(
    keys.authority,
    exchange,
    collateral,
    childSubaccount,
  );
  const marketKeys = {
    symbol: SYMBOL,
    orderbook: m.marketAccount,
    spline: await splineAddress(m.marketAccount),
  };
  const venue = async (funding: boolean): Promise<VenueAccounts> => {
    const input = {
      funding,
      exchange,
      market: marketKeys,
      traders,
      collateral,
      flight: null,
      onboarding: Onboarding.None,
    };
    return { params: venueParams(input), tail: await venueTail(input) };
  };

  await onboardThroughApi({
    rpc,
    apiUrl: cluster.file.onboardingApiUrl ?? values.control!,
    traderAuthority: keys.authority,
    feePayer: owner,
  });
  for (let i = 0; i < 100 && !(await account(traders.parentTrader)); i++) await sleep(400);

  await sendInstructions(
    rpc,
    owner,
    [
      computeUnitLimit(1_000_000),
      await createPolicyInstruction({
        owner: owner.address,
        ownerCollateral: ownerUsdc,
        params: {
          policyId,
          collateral: BigInt(Math.round(usd * 1e6)),
          curve: settings(params),
          maxSlippageBps: SLIPPAGE_BPS,
          tipLamports: TIP_LAMPORTS,
          tipDeposit: TIP_DEPOSIT,
          minEntryPrice: (entry * 99n) / 100n,
          maxEntryPrice: (entry * 101n) / 100n,
          childSubaccount,
        },
        venue: await venue(true),
        programId: cluster.programId,
      }),
    ],
    [],
    { lookupTables, timeoutMs: 90_000 },
  );
  return {
    spec,
    owner,
    ownerUsdc,
    policyKey: keys.policy,
    authority: keys.authority,
    tipVault: keys.tipVault,
    venue,
    log: [],
    startUsdc,
  };
}

async function policy(trade: Trade): Promise<Policy> {
  return decodePolicy((await account(trade.policyKey))!);
}

/** Wait until the crank has done whatever this price calls for. */
async function settle(trade: Trade, m: PhoenixMarket): Promise<Policy> {
  for (let i = 0; i < 60; i++) {
    const p = await policy(trade);
    const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
    const preview = previewStep(p, {
      market: {
        markPrice: m.markPriceTicks,
        priceSlot: m.markPriceSlot,
        maxMultiplier: Number(m.tier0MaxLeverage) * 100,
      },
      slot,
      maxPriceAgeSlots: 150n,
    });
    if (!rebalanceDue(preview) || preview.kind === "stateUpdate") return p;
    await sleep(1_000);
  }
  return policy(trade);
}

function record(trade: Trade, p: Policy, price: number, lotsBefore: bigint, usdPerTick: number) {
  const mark = BigInt(Math.round(price / usdPerTick));
  const equity = Number(estimateEquity(p, mark)) / 1e6;
  const notional = Number(p.positionBaseLots) * Number(mark * p.tickSize);
  const leverage =
    p.status === PolicyStatus.Active && equity > 0
      ? `${(notional / 1e6 / equity).toFixed(2)}x`
      : "closed";
  const event =
    p.status !== PolicyStatus.Active
      ? trade.spec.direction < 0
        ? "STOP HIT, closed"
        : "TAKE-PROFIT HIT, closed"
      : p.positionBaseLots !== lotsBefore
        ? `mark reached: leverage set to ${p.effectiveMultiplier / 100}x`
        : "";
  trade.log.push({ price, leverage, equity: Number(equity.toFixed(2)), event });
}

async function close(trade: Trade): Promise<number> {
  const send = async () =>
    sendInstructions(
      rpc,
      trade.owner,
      [
        computeUnitLimit(1_000_000),
        await closePolicyInstruction({
          owner: trade.owner.address,
          policy: trade.policyKey,
          authority: trade.authority,
          ownerCollateral: trade.ownerUsdc,
          maxSlippageBps: SLIPPAGE_BPS,
          venue: await trade.venue(true),
          programId: cluster.programId,
        }),
      ],
      [],
      { lookupTables, timeoutMs: 90_000 },
    );
  // Phoenix holds collateral back during its deposit cooldown; collect it.
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await send();
    } catch (error) {
      if (!(error instanceof TransactionFailed)) throw error;
    }
    if ((await policy(trade)).status === PolicyStatus.Closed) break;
    await sleep(5_000);
  }
  await sendInstructions(
    rpc,
    trade.owner,
    [
      withdrawTipsInstruction({
        owner: trade.owner.address,
        policy: trade.policyKey,
        tipVault: trade.tipVault,
        programId: cluster.programId,
      }),
    ],
    [],
    { timeoutMs: 90_000 },
  );
  return usdcBalance(trade.ownerUsdc);
}

async function runPair(specs: Spec[], entryUsd: number, usdPerTick: number) {
  const m = await setPrice(entryUsd, usdPerTick);
  const trades: Trade[] = [];
  for (const [i, spec] of specs.entries()) trades.push(await open(spec, m, i));
  for (const trade of trades) {
    trade.log.push({
      price: entryUsd,
      leverage: "5.00x",
      equity: Number((await policy(trade)).lastEquity) / 1e6,
      event: "opened",
    });
  }
  const direction = specs[0]!.direction;
  // 1% steps; the last one goes just through the stop or take-profit.
  for (const pct of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10.2]) {
    const price = Number((entryUsd * (1 + (direction * pct) / 100)).toFixed(4));
    const before = await Promise.all(trades.map(async (t) => (await policy(t)).positionBaseLots));
    const moved = await setPrice(price, usdPerTick);
    for (const [i, trade] of trades.entries()) {
      const p = await settle(trade, moved);
      record(trade, p, price, before[i]!, usdPerTick);
    }
    process.stdout.write(`  ${direction < 0 ? "-" : "+"}${pct}% at $${price}\n`);
  }
  // Let the crank record the native stop or take-profit, then close.
  await sleep(4_000);
  const results = [];
  for (const trade of trades) {
    const after = await close(trade);
    results.push({ trade, returned: after });
  }
  return results;
}

const m0 = await market();
const usdPerTick = (Number(m0.tickSize) * 10 ** m0.baseLotDecimals) / 1e6;
const entryUsd = Number((Number(m0.markPriceTicks) * usdPerTick).toFixed(2));
process.stdout.write(`${SYMBOL} entry held at $${entryUsd}; $${usd} per trade, 5x start\n`);

const results = [];
try {
  process.stdout.write("falling to the stop (-10%):\n");
  results.push(...(await runPair(SPECS.slice(0, 2), entryUsd, usdPerTick)));
  process.stdout.write("rising to the take-profit (+10%):\n");
  results.push(...(await runPair(SPECS.slice(2), entryUsd, usdPerTick)));
} finally {
  await control("/live", { symbol: SYMBOL });
}

for (const { trade, returned } of results) {
  process.stdout.write(`\n${trade.spec.name}\n`);
  for (const row of trade.log) {
    process.stdout.write(
      `  $${row.price.toFixed(2).padStart(8)}  ${row.leverage.padStart(7)}  money $${row.equity.toFixed(2).padStart(8)}  ${row.event}\n`,
    );
  }
  const net = returned - trade.startUsdc + usd;
  process.stdout.write(
    `  put in $${usd.toFixed(2)}, got back $${net.toFixed(2)} (${net >= usd ? "+" : ""}${(net - usd).toFixed(2)})\n`,
  );
}
