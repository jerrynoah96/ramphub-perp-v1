/**
 * `config/<cluster>.json`: the deployer's settings for one cluster. The
 * `config` section is what `update-config` writes on chain; the frontend and
 * crank read `programId`, `markets` and `lookupTable` from the same file.
 */

import { readFile } from "node:fs/promises";

import { address, type Address } from "@solana/kit";
import {
  MAX_FLIGHT_FEE_BPS,
  type CollateralKeys,
  type Config,
  type InitializeConfigParams,
  type UpdateConfigParams,
} from "@ramphub-perp/sdk";

const NONE = address("11111111111111111111111111111111");

export interface ClusterFile {
  cluster: string;
  rpcUrl: string;
  programId: string;
  /** Phoenix exchange keys: the API URL or a saved copy. */
  phoenixExchangeKeys: string;
  /** Market symbols to support (resolved through the perp asset map). */
  markets: string[];
  config: {
    maxPriceAgeSlots: number;
    flightEnabled: boolean;
    flightFeeBps: number;
    flightBuilderAuthority: string | null;
    flightBuilderTraderAccount: string | null;
    newPoliciesPaused: boolean;
  };
  /** Created with `create-lookup-table`; `null` until then. */
  lookupTable: string | null;
  /** Phoenix's builder onboarding API; Phoenix's public API when absent. */
  onboardingApiUrl?: string;
  /** Ember and its USDC mint; mainnet's when absent (a local exchange has its own). */
  collateral?: { usdcMint: string; emberState: string; emberVault: string };
}

export interface Cluster {
  file: ClusterFile;
  programId: Address;
  lookupTable: Address | null;
  collateral: CollateralKeys | null;
  update: UpdateConfigParams;
}

export class ClusterFileError extends Error {}

function optionalAddress(value: string | null, name: string): Address | null {
  if (value === null) return null;
  try {
    return address(value);
  } catch {
    throw new ClusterFileError(`${name} is not a valid address: "${value}"`);
  }
}

/** Validate a parsed cluster file; every problem is reported by name. */
export function parseCluster(file: ClusterFile): Cluster {
  const c = file.config;
  if (!Number.isInteger(c.maxPriceAgeSlots) || c.maxPriceAgeSlots < 25) {
    throw new ClusterFileError("config.maxPriceAgeSlots must be a positive whole number");
  }
  if (
    !Number.isInteger(c.flightFeeBps) ||
    c.flightFeeBps < 0 ||
    c.flightFeeBps > MAX_FLIGHT_FEE_BPS
  ) {
    throw new ClusterFileError(`config.flightFeeBps must be 0 to ${MAX_FLIGHT_FEE_BPS}`);
  }
  const builderAuthority = optionalAddress(
    c.flightBuilderAuthority,
    "config.flightBuilderAuthority",
  );
  const builderTrader = optionalAddress(
    c.flightBuilderTraderAccount,
    "config.flightBuilderTraderAccount",
  );
  if (c.flightEnabled && (!builderAuthority || !builderTrader)) {
    throw new ClusterFileError(
      "config.flightEnabled needs flightBuilderAuthority and flightBuilderTraderAccount (BLOCKERS.md B-003)",
    );
  }
  const programId = optionalAddress(file.programId, "programId");
  if (!programId) throw new ClusterFileError("programId is required");
  return {
    file,
    programId,
    lookupTable: optionalAddress(file.lookupTable, "lookupTable"),
    collateral: file.collateral
      ? {
          usdcMint: optionalAddress(file.collateral.usdcMint, "collateral.usdcMint")!,
          emberState: optionalAddress(file.collateral.emberState, "collateral.emberState")!,
          emberVault: optionalAddress(file.collateral.emberVault, "collateral.emberVault")!,
        }
      : null,
    update: {
      maxPriceAgeSlots: BigInt(c.maxPriceAgeSlots),
      flightFeeBps: c.flightFeeBps,
      flightEnabled: c.flightEnabled,
      flightBuilderAuthority: builderAuthority ?? NONE,
      flightBuilderTraderAccount: builderTrader ?? NONE,
      newPoliciesPaused: c.newPoliciesPaused,
    },
  };
}

export async function loadCluster(path: string): Promise<Cluster> {
  let file: ClusterFile;
  try {
    file = JSON.parse(await readFile(path, "utf8")) as ClusterFile;
  } catch (error) {
    throw new ClusterFileError(`cannot read ${path}: ${(error as Error).message}`);
  }
  return parseCluster(file);
}

/** `initialize_config` takes the same settings without the pause flag. */
export function initializeParams(cluster: Cluster): InitializeConfigParams {
  const { newPoliciesPaused: _paused, ...params } = cluster.update;
  return params;
}

/** Fields where the on-chain config differs from the file. */
export function configDiff(onChain: Config, wanted: UpdateConfigParams): string[] {
  const pairs: [string, unknown, unknown][] = [
    ["maxPriceAgeSlots", onChain.maxPriceAgeSlots, wanted.maxPriceAgeSlots],
    ["flightFeeBps", onChain.flightFeeBps, wanted.flightFeeBps],
    ["flightEnabled", onChain.flightEnabled, wanted.flightEnabled],
    ["flightBuilderAuthority", onChain.flightBuilderAuthority, wanted.flightBuilderAuthority],
    [
      "flightBuilderTraderAccount",
      onChain.flightBuilderTraderAccount,
      wanted.flightBuilderTraderAccount,
    ],
    ["newPoliciesPaused", onChain.newPoliciesPaused, wanted.newPoliciesPaused],
  ];
  return pairs.filter(([, a, b]) => a !== b).map(([name, a, b]) => `${name}: ${a} -> ${b}`);
}
