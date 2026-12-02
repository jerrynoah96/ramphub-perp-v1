/**
 * An RPC client that waits and retries when the node rate-limits it (HTTP
 * 429). The public devnet RPC limits callers by IP, and a hosted control API
 * shares its outgoing IP with other services, so a price move can be turned
 * away even when this service sends little (D-058).
 */

import {
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  type RpcTransport,
} from "@solana/kit";

export interface RetryOptions {
  /** Attempts in all, including the first. */
  attempts: number;
  /** Wait before the first retry; doubles each time. */
  baseDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY: RetryOptions = { attempts: 6, baseDelayMs: 400 };

function rateLimited(error: unknown): boolean {
  return (
    isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
    error.context.statusCode === 429
  );
}

/** Wraps `transport` so a 429 is retried with exponential backoff. */
export function retryOn429(
  transport: RpcTransport,
  {
    attempts,
    baseDelayMs,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: RetryOptions = DEFAULT_RETRY,
): RpcTransport {
  return (async (config: Parameters<RpcTransport>[0]) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transport(config);
      } catch (error) {
        if (!rateLimited(error) || attempt >= attempts) throw error;
        // Jitter, so several callers rate-limited together don't retry together.
        await sleep(baseDelayMs * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      }
    }
  }) as RpcTransport;
}

/** `createSolanaRpc` with 429 retries. */
export function createRetryingRpc(url: string, retry?: RetryOptions) {
  return createSolanaRpcFromTransport(retryOn429(createDefaultRpcTransport({ url }), retry));
}
