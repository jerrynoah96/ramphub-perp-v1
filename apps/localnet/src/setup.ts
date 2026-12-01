/**
 * Bootstrap a local cluster for the simulated venue: program config (the
 * admin is the program's upgrade authority), a mock USDC mint, stub markets
 * shaped like Phoenix's SOL, BTC and ETH markets, and their payout vaults.
 */

import { getCreateAccountInstruction } from "@solana-program/system";
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
} from "@solana-program/token";
import {
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  BPF_LOADER_UPGRADEABLE,
  PROGRAM_ID,
  findConfigAddress,
  initializeConfigInstruction,
  stubInitMarketInstruction,
  stubMarketAddress,
  stubVaultAuthority,
  usdToTicks,
} from "@ramphub-perp/sdk";

import { send } from "./tx.js";

const SYSTEM = address("11111111111111111111111111111111");
export const USDC_DECIMALS = 6;
const USDC = 1_000_000n;
/** Payout vault of each stub market (pays profits and returns collateral). */
const VAULT_LIQUIDITY = 1_000_000_000n * USDC;

export interface MarketSpec {
  symbol: string;
  marketId: bigint;
  assetId: number;
  /** Starting mark price in USD. */
  priceUsd: number;
  tickSize: bigint;
  baseLotDecimals: number;
  maxLeverage: number;
  /** Maintenance margin as a share of initial margin (Phoenix risk factor). */
  maintenanceFactorBps: number;
  /** Taker fee in parts per million (Phoenix `takerFeeMicro`). */
  takerFeePpm: number;
}

/** Phoenix's SOL, BTC and ETH parameters (perp-api, 2026-10-02). */
export const DEFAULT_MARKETS: MarketSpec[] = [
  {
    symbol: "SOL",
    marketId: 0n,
    assetId: 0,
    priceUsd: 150,
    tickSize: 100n,
    baseLotDecimals: 2,
    maxLeverage: 25,
    maintenanceFactorBps: 5000,
    takerFeePpm: 350,
  },
  {
    symbol: "BTC",
    marketId: 1n,
    assetId: 1,
    priceUsd: 60_000,
    tickSize: 100n,
    baseLotDecimals: 4,
    maxLeverage: 40,
    maintenanceFactorBps: 5000,
    takerFeePpm: 350,
  },
  {
    symbol: "ETH",
    marketId: 2n,
    assetId: 2,
    priceUsd: 3_000,
    tickSize: 100n,
    baseLotDecimals: 3,
    maxLeverage: 25,
    maintenanceFactorBps: 5000,
    takerFeePpm: 350,
  },
];

export interface DeployedMarket {
  symbol: string;
  marketId: string;
  assetId: number;
  address: Address;
  vault: Address;
  tickSize: string;
  baseLotDecimals: number;
  maxLeverage: number;
  maintenanceFactorBps: number;
  takerFeePpm: number;
}

/** Everything a client needs to use the local cluster (`.localnet/deployment.json`). */
export interface Deployment {
  cluster: "localnet";
  venue: "stub";
  rpcUrl: string;
  programId: Address;
  admin: Address;
  usdcMint: Address;
  usdcDecimals: number;
  maxPriceAgeSlots: string;
  markets: DeployedMarket[];
}

/** Starting prices from Phoenix's public API, when reachable. */
export async function livePrices(
  symbols: string[],
  timeoutMs = 3_000,
): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  await Promise.all(
    symbols.map(async (symbol) => {
      try {
        const response = await fetch(
          `https://perp-api.phoenix.trade/v1/market/${symbol}/mark-price`,
          { signal: AbortSignal.timeout(timeoutMs) },
        );
        if (!response.ok) return;
        const body = (await response.json()) as { markPrice?: { price?: number } };
        const price = body.markPrice?.price;
        if (typeof price === "number" && price > 0) prices.set(symbol, price);
      } catch {
        // Offline: keep the default.
      }
    }),
  );
  return prices;
}

async function programDataAddress(programId: Address): Promise<Address> {
  const [programData] = await getProgramDerivedAddress({
    programAddress: BPF_LOADER_UPGRADEABLE,
    seeds: [getAddressEncoder().encode(programId)],
  });
  return programData;
}

export interface BootstrapOptions {
  rpc: Rpc<SolanaRpcApi>;
  rpcUrl: string;
  /** Program upgrade authority, config admin, mint authority, market admin. */
  admin: KeyPairSigner;
  markets?: MarketSpec[];
  programId?: Address;
  maxPriceAgeSlots?: bigint;
}

export async function bootstrap(options: BootstrapOptions): Promise<Deployment> {
  const { rpc, admin } = options;
  const programId = options.programId ?? PROGRAM_ID;
  const maxPriceAgeSlots = options.maxPriceAgeSlots ?? 150n;

  // Program config: only the upgrade authority may create it.
  const config = (await findConfigAddress(programId)).address;
  const existing = await rpc.getAccountInfo(config, { encoding: "base64" }).send();
  if (!existing.value) {
    await send(rpc, admin, [
      await initializeConfigInstruction({
        admin: admin.address,
        programData: await programDataAddress(programId),
        params: {
          maxPriceAgeSlots,
          flightFeeBps: 0,
          flightEnabled: false,
          flightBuilderAuthority: SYSTEM,
          flightBuilderTraderAccount: SYSTEM,
        },
        programId,
      }),
    ]);
  }

  // Mock USDC with six decimals, minted by the admin.
  const mint = await generateKeyPairSigner();
  const space = BigInt(getMintSize());
  const rent = await rpc.getMinimumBalanceForRentExemption(space).send();
  await send(rpc, admin, [
    getCreateAccountInstruction({
      payer: admin,
      newAccount: mint,
      lamports: rent,
      space,
      programAddress: TOKEN_PROGRAM_ADDRESS,
    }),
    getInitializeMint2Instruction({
      mint: mint.address,
      decimals: USDC_DECIMALS,
      mintAuthority: admin.address,
      freezeAuthority: null,
    }),
  ]);

  const markets: DeployedMarket[] = [];
  for (const spec of options.markets ?? DEFAULT_MARKETS) {
    const market = await stubMarketAddress(spec.marketId, programId);
    const vaultAuthority = await stubVaultAuthority(market, programId);
    const [vault] = await findAssociatedTokenPda({
      owner: vaultAuthority,
      mint: mint.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    await send(rpc, admin, [
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: admin,
        owner: vaultAuthority,
        mint: mint.address,
      }),
      getMintToInstruction({
        mint: mint.address,
        token: vault,
        mintAuthority: admin,
        amount: VAULT_LIQUIDITY,
      }),
      await stubInitMarketInstruction({
        admin: admin.address,
        vault,
        collateralMint: mint.address,
        params: {
          marketId: spec.marketId,
          markPrice: usdToTicks(spec.priceUsd, {
            tickSize: spec.tickSize,
            baseLotDecimals: spec.baseLotDecimals,
          }),
          tickSize: spec.tickSize,
          baseLotDecimals: spec.baseLotDecimals,
          maxMultiplier: spec.maxLeverage * 100,
          maintenanceFactorBps: spec.maintenanceFactorBps,
          feePpm: spec.takerFeePpm,
          assetId: spec.assetId,
          liquidityCapLots: 0n,
        },
        programId,
      }),
    ]);
    markets.push({
      symbol: spec.symbol,
      marketId: spec.marketId.toString(),
      assetId: spec.assetId,
      address: market,
      vault,
      tickSize: spec.tickSize.toString(),
      baseLotDecimals: spec.baseLotDecimals,
      maxLeverage: spec.maxLeverage,
      maintenanceFactorBps: spec.maintenanceFactorBps,
      takerFeePpm: spec.takerFeePpm,
    });
  }

  return {
    cluster: "localnet",
    venue: "stub",
    rpcUrl: options.rpcUrl,
    programId,
    admin: admin.address,
    usdcMint: mint.address,
    usdcDecimals: USDC_DECIMALS,
    maxPriceAgeSlots: maxPriceAgeSlots.toString(),
    markets,
  };
}
