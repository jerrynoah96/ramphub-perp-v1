import { createSolanaRpc, type Rpc, type SolanaRpcApi } from "@solana/kit";

import { config } from "./config";

let rpc: Rpc<SolanaRpcApi> | null = null;

/** One RPC client for the app. */
export function getRpc(): Rpc<SolanaRpcApi> {
  rpc ??= createSolanaRpc(config.rpcUrl);
  return rpc;
}

export function decodeBase64(data: readonly [string, string] | string): Uint8Array {
  const text = typeof data === "string" ? data : data[0];
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** A fetch that gives up after `ms`, so a dead service never hangs the UI. */
export async function fetchJson<T>(url: string, init: RequestInit = {}, ms = 4_000): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}
