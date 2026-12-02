/**
 * Which cluster the app talks to. Everything comes from public environment
 * variables, so pointing the app at another cluster is configuration only.
 *
 * - `NEXT_PUBLIC_CLUSTER`: `localnet` (default) or `mainnet`.
 * - `NEXT_PUBLIC_RPC_URL`: JSON-RPC endpoint.
 * - `NEXT_PUBLIC_INDEXER_URL`: the read-only indexer; the app reads the chain
 *   directly when it is unreachable.
 * - `NEXT_PUBLIC_LOCALNET_CONTROL_URL`: the local cluster's control API
 *   (deployment, faucet, prices); localnet only.
 * - `NEXT_PUBLIC_PROGRAM_ID`, `NEXT_PUBLIC_LOOKUP_TABLE`: mainnet settings
 *   from `config/mainnet.json`.
 * - `NEXT_PUBLIC_PRIVY_APP_ID`: turns on "Continue with Google" (a Privy
 *   embedded wallet, D-055); without it only browser wallets connect.
 * - `NEXT_PUBLIC_AURORA_APP_KEY`: turns on deposits from other chains through
 *   Aurora Intents (D-057); public by design.
 */

import { address, type Address } from "@solana/kit";
import { PROGRAM_ID } from "@ramphub-perp/sdk";

export type ClusterName = "localnet" | "mainnet";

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

const cluster: ClusterName = process.env.NEXT_PUBLIC_CLUSTER === "mainnet" ? "mainnet" : "localnet";

export const config: AppConfig = {
  cluster,
  rpcUrl:
    set(process.env.NEXT_PUBLIC_RPC_URL) ??
    (cluster === "mainnet" ? "https://api.mainnet-beta.solana.com" : "http://127.0.0.1:8899"),
  indexerUrl:
    set(process.env.NEXT_PUBLIC_INDEXER_URL) ??
    (cluster === "localnet" ? "http://127.0.0.1:8787" : null),
  controlUrl:
    cluster === "localnet"
      ? (set(process.env.NEXT_PUBLIC_LOCALNET_CONTROL_URL) ?? "http://127.0.0.1:8788")
      : null,
  programId: process.env.NEXT_PUBLIC_PROGRAM_ID
    ? address(process.env.NEXT_PUBLIC_PROGRAM_ID)
    : PROGRAM_ID,
  lookupTable: process.env.NEXT_PUBLIC_LOOKUP_TABLE
    ? address(process.env.NEXT_PUBLIC_LOOKUP_TABLE)
    : null,
  chain: cluster === "mainnet" ? "solana:mainnet" : "solana:localnet",
  phoenixApiUrl: set(process.env.NEXT_PUBLIC_PHOENIX_API_URL) ?? "https://perp-api.phoenix.trade",
  privyAppId: set(process.env.NEXT_PUBLIC_PRIVY_APP_ID) ?? null,
  auroraAppKey: set(process.env.NEXT_PUBLIC_AURORA_APP_KEY) ?? null,
};

/** Solana Explorer link for a transaction or account on this cluster. */
export function explorerUrl(kind: "tx" | "address", id: string): string {
  const base = `https://explorer.solana.com/${kind}/${id}`;
  if (config.cluster === "mainnet") return base;
  return `${base}?cluster=custom&customUrl=${encodeURIComponent(config.rpcUrl)}`;
}
