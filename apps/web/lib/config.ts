/**
 * Which cluster the app talks to. Everything comes from public environment
 * variables, so pointing the app at another cluster is configuration only.
 *
 * - `NEXT_PUBLIC_CLUSTER`: `localnet` (default), `devnet` (the public demo on
 *   the simulated venue, D-058; like localnet it is driven by a control API)
 *   or `mainnet`.
 * - `NEXT_PUBLIC_RPC_URL`: JSON-RPC endpoint.
 * - `NEXT_PUBLIC_INDEXER_URL`: the read-only indexer; the app reads the chain
 *   directly when it is unreachable.
 * - `NEXT_PUBLIC_LOCALNET_CONTROL_URL`: the simulated cluster's control API
 *   (deployment, faucet, prices); localnet and devnet only.
 * - `NEXT_PUBLIC_PROGRAM_ID`, `NEXT_PUBLIC_LOOKUP_TABLE`: mainnet settings
 *   from `config/mainnet.json`.
 * - `NEXT_PUBLIC_PRIVY_APP_ID`: turns on "Continue with Google" (a Privy
 *   embedded wallet, D-055); without it only browser wallets connect.
 * - `NEXT_PUBLIC_AURORA_APP_KEY`: turns on deposits from other chains through
 *   Aurora Intents (D-057); public by design.
 */

import { address, type Address } from "@solana/kit";
import { PROGRAM_ID } from "@ramphub-perp/sdk";

export type ClusterName = "localnet" | "devnet" | "mainnet";

export interface AppConfig {
  cluster: ClusterName;
  rpcUrl: string;
  indexerUrl: string | null;
  controlUrl: string | null;
  programId: Address;
  lookupTable: Address | null;
  /** Wallet Standard chain id. */
  chain: `solana:${string}`;
  phoenixApiUrl: string;
  /** Privy app for Google sign-in; null keeps browser wallets only. */
  privyAppId: string | null;
  /** Aurora Intents key for deposits from other chains; null hides them. */
  auroraAppKey: string | null;
}

/** An empty variable (as `.env.example` leaves them) counts as unset. */
const set = (value: string | undefined) => (value ? value : undefined);

const named = process.env.NEXT_PUBLIC_CLUSTER;
const cluster: ClusterName = named === "mainnet" || named === "devnet" ? named : "localnet";

const DEFAULT_RPC: Record<ClusterName, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};

export const config: AppConfig = {
  cluster,
  rpcUrl: set(process.env.NEXT_PUBLIC_RPC_URL) ?? DEFAULT_RPC[cluster],
  indexerUrl:
    set(process.env.NEXT_PUBLIC_INDEXER_URL) ??
    (cluster === "localnet" ? "http://127.0.0.1:8787" : null),
  controlUrl:
    cluster === "localnet"
      ? (set(process.env.NEXT_PUBLIC_LOCALNET_CONTROL_URL) ?? "http://127.0.0.1:8788")
      : cluster === "devnet"
        ? (set(process.env.NEXT_PUBLIC_LOCALNET_CONTROL_URL) ?? null)
        : null,
  programId: process.env.NEXT_PUBLIC_PROGRAM_ID
    ? address(process.env.NEXT_PUBLIC_PROGRAM_ID)
    : PROGRAM_ID,
  lookupTable: process.env.NEXT_PUBLIC_LOOKUP_TABLE
    ? address(process.env.NEXT_PUBLIC_LOOKUP_TABLE)
    : null,
  chain: `solana:${cluster}`,
  phoenixApiUrl: set(process.env.NEXT_PUBLIC_PHOENIX_API_URL) ?? "https://perp-api.phoenix.trade",
  privyAppId: set(process.env.NEXT_PUBLIC_PRIVY_APP_ID) ?? null,
  auroraAppKey: set(process.env.NEXT_PUBLIC_AURORA_APP_KEY) ?? null,
};

/**
 * Solana's devnet faucet. The devnet demo's own faucet mints test USDC only;
 * visitors get devnet SOL for fees and deposits here (D-065).
 */
export const DEVNET_SOL_FAUCET_URL = "https://faucet.solana.com";

/** Solana Explorer link for a transaction or account on this cluster. */
export function explorerUrl(kind: "tx" | "address", id: string): string {
  const base = `https://explorer.solana.com/${kind}/${id}`;
  if (config.cluster === "mainnet") return base;
  if (config.cluster === "devnet" && !process.env.NEXT_PUBLIC_RPC_URL)
    return `${base}?cluster=devnet`;
  return `${base}?cluster=custom&customUrl=${encodeURIComponent(config.rpcUrl)}`;
}
