import { address, signature, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import { describe, expect, it } from "vitest";

import { fetchPolicyHistory, type RecordedStep } from "../src/history.js";

const POLICY = address("BbJ9o7xwo7r2uTJyXtpdTawi6mcXPoY5kmBMeGUtRxC");
const SIG_A = signature(
  "3u6PkbCQUCyoykKzm2FmaGyezBWPBkaPjyZukMrcuU1kpve4PB2tDQdxRRJr19fiffF9PkwmLv1sMmeFJ6hQnef4",
);
const SIG_B = signature(
  "yZjMJKkpRcjrEPEv5e65ws31A27kQPipTabDK8pGxW8dcjbAZaojTQhsWHvfmfMDhnVijGUyFFDBcCgukJ5rMc8",
);

/** A node that lists `listed` and serves the transactions in `served`. */
function fakeRpc(listed: Signature[], served: Set<Signature>) {
  const fetched: Signature[] = [];
  const rpc = {
    getSignaturesForAddress: () => ({
      send: async () => listed.map((s) => ({ signature: s, err: null })),
    }),
    getTransaction: (s: Signature) => ({
      send: async () => {
        fetched.push(s);
        if (!served.has(s)) return null;
        return {
          blockTime: 1n,
          transaction: { message: { accountKeys: [] } },
          meta: { err: null, loadedAddresses: null, innerInstructions: [] },
        };
      },
    }),
  } as unknown as Rpc<SolanaRpcApi>;
  return { rpc, fetched };
}

describe("fetchPolicyHistory", () => {
  it("reads each transaction once with a cache", async () => {
    const { rpc, fetched } = fakeRpc([SIG_B, SIG_A], new Set([SIG_A, SIG_B]));
    const cache = new Map<Signature, RecordedStep[]>();
    const first = await fetchPolicyHistory(rpc, POLICY, { cache });
    const second = await fetchPolicyHistory(rpc, POLICY, { cache });
    expect(first.complete && second.complete).toBe(true);
    expect(fetched).toEqual([SIG_B, SIG_A]);
  });

  it("reports a listed transaction the node does not serve yet, and reads it again", async () => {
    const served = new Set([SIG_A]);
    const { rpc, fetched } = fakeRpc([SIG_B, SIG_A], served);
    const cache = new Map<Signature, RecordedStep[]>();
    const page = await fetchPolicyHistory(rpc, POLICY, { cache });
    expect(page.complete).toBe(false);
    expect(page.newest).toBe(SIG_B);
    expect(cache.has(SIG_B)).toBe(false);

    served.add(SIG_B);
    expect((await fetchPolicyHistory(rpc, POLICY, { cache })).complete).toBe(true);
    expect(fetched).toEqual([SIG_B, SIG_A, SIG_B]);
  });
});
