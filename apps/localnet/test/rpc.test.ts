import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
  type RpcTransport,
} from "@solana/kit";
import { describe, expect, it } from "vitest";

import { retryOn429 } from "../src/rpc.js";

const httpError = (statusCode: number) =>
  new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(),
    message: "HTTP error",
    statusCode,
  });

function flaky(failures: unknown[]) {
  let calls = 0;
  const transport = (async () => {
    const failure = failures[calls++];
    if (failure) throw failure;
    return { ok: true };
  }) as unknown as RpcTransport;
  return { transport, calls: () => calls };
}

const config = { payload: {} } as Parameters<RpcTransport>[0];

describe("retryOn429", () => {
  it("retries rate-limited calls with growing waits", async () => {
    const waits: number[] = [];
    const { transport, calls } = flaky([httpError(429), httpError(429)]);
    const wrapped = retryOn429(transport, {
      attempts: 5,
      baseDelayMs: 100,
      sleep: async (ms) => void waits.push(ms),
    });
    expect(await wrapped(config)).toEqual({ ok: true });
    expect(calls()).toBe(3);
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(75);
    expect(waits[1]).toBeGreaterThanOrEqual(150);
  });

  it("gives up after the last attempt", async () => {
    const { transport, calls } = flaky([httpError(429), httpError(429), httpError(429)]);
    const wrapped = retryOn429(transport, { attempts: 3, baseDelayMs: 1, sleep: async () => {} });
    await expect(wrapped(config)).rejects.toThrow();
    expect(calls()).toBe(3);
  });

  it("does not retry other errors", async () => {
    const { transport, calls } = flaky([httpError(500)]);
    const wrapped = retryOn429(transport, { attempts: 5, baseDelayMs: 1, sleep: async () => {} });
    await expect(wrapped(config)).rejects.toThrow();
    expect(calls()).toBe(1);
  });
});
