import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getAddressDecoder, type Address } from "@solana/kit";
import { PolicyStatus, decodePolicy, hexToBytes } from "@ramphub-perp/sdk";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { route } from "../src/api.js";
import { Store } from "../src/db.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const vectors: any = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../test-vectors/program-codec.json", import.meta.url)),
    "utf8",
  ),
);

const fake = (n: number): Address => {
  const bytes = new Uint8Array(32);
  bytes[0] = n;
  return getAddressDecoder().decode(bytes);
};

describe("indexer API", () => {
  let store: Store;
  const sample = decodePolicy(hexToBytes(vectors.layouts.policy.sampleHex));
  const get = (path: string) => route(store, "GET", new URL(path, "http://localhost"));

  beforeAll(async () => {
    store = new Store(join(await mkdtemp(join(tmpdir(), "indexer-")), "test.sqlite"));
    store.upsertPolicy({ address: fake(1), policy: { ...sample, status: PolicyStatus.Active } });
    store.upsertPolicy({ address: fake(2), policy: { ...sample, status: PolicyStatus.Closed } });
    store.upsertPolicy({ address: fake(3), policy: { ...sample, owner: fake(9) } });
  });

  it("lists policies by owner and status", () => {
    expect((get("/policies").body as unknown[]).length).toBe(3);
    const active = get("/policies?status=active").body as { address: string }[];
    expect(active.map((p) => p.address)).toEqual([fake(1)]);
    const mine = get(`/policies?owner=${fake(9)}`).body as { address: string }[];
    expect(mine.map((p) => p.address)).toEqual([fake(3)]);
  });

  it("serves one policy with its steps, as JSON with string bigints", () => {
    const result = get(`/policies/${fake(1)}`);
    expect(result.status).toBe(200);
    const body = result.body as { policy: { entryPrice: string }; steps: unknown[] };
    expect(body.policy.entryPrice).toBe(sample.entryPrice.toString());
    expect(body.steps).toEqual([]);
  });

  it("explains bad requests", () => {
    expect(get("/policies?status=open")).toMatchObject({ status: 400 });
    expect(get(`/policies/${fake(7)}`)).toMatchObject({ status: 404 });
    expect(get("/nowhere")).toMatchObject({ status: 404 });
    expect(route(store, "POST", new URL("http://localhost/policies"))).toMatchObject({
      status: 405,
    });
    expect(get("/health").body).toMatchObject({ ok: true, policies: 3, steps: 0 });
  });
});
