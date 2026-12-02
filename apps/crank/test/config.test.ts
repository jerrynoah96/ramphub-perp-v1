import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PROGRAM_ID, PHOENIX_GLOBAL_CONFIG } from "@ramphub-perp/sdk";
import { describe, expect, it } from "vitest";

import { ConfigError, loadExchangeKeys, loadKeypair, parseConfig } from "../src/config.js";
import { DEFAULT_PLANNER_OPTIONS } from "../src/planner.js";

const BASE = ["--rpc", "http://127.0.0.1:8899", "--keypair", "/tmp/crank.json"];
const LOOKUP = "AddressLookupTab1e1111111111111111111111111";

describe("parseConfig", () => {
  it("applies defaults", () => {
    const config = parseConfig(BASE, {});
    expect(config).toMatchObject({
      rpcUrl: "http://127.0.0.1:8899",
      keypairPath: "/tmp/crank.json",
      venue: "phoenix",
      programId: PROGRAM_ID,
      lookupTables: [],
      planner: DEFAULT_PLANNER_OPTIONS,
      priorityFeeMicroLamports: 0n,
      intervalMs: 2000,
      dryRun: false,
      once: false,
    });
  });

  it("reads flags, with flags taking precedence over the environment", () => {
    const config = parseConfig(
      [
        ...BASE,
        "--venue",
        "stub",
        "--min-tip",
        "10000",
        "--priority-fee",
        "2500",
        "--state-updates",
        "all",
        "--max-per-tick",
        "5",
        "--interval",
        "500",
        "--lookup-tables",
        `${LOOKUP}, ${LOOKUP}`,
        "--dry-run",
        "--once",
      ],
      { RAMPHUB_VENUE: "phoenix", RAMPHUB_MIN_TIP: "1" },
    );
    expect(config).toMatchObject({
      venue: "stub",
      priorityFeeMicroLamports: 2500n,
      intervalMs: 500,
      lookupTables: [LOOKUP, LOOKUP],
      dryRun: true,
      once: true,
      planner: { minTipLamports: 10_000n, stateUpdates: "all", maxPerTick: 5 },
    });
  });

  it("falls back to the environment", () => {
    const config = parseConfig([], {
      RAMPHUB_RPC_URL: "http://rpc",
      RAMPHUB_CRANK_KEYPAIR: "/k.json",
      RAMPHUB_PROGRAM_ID: PHOENIX_GLOBAL_CONFIG,
      RAMPHUB_DRY_RUN: "1",
    });
    expect(config).toMatchObject({
      rpcUrl: "http://rpc",
      keypairPath: "/k.json",
      programId: PHOENIX_GLOBAL_CONFIG,
      dryRun: true,
    });
  });

  it("explains what is wrong", () => {
    expect(() => parseConfig([], {})).toThrow(/--rpc or RAMPHUB_RPC_URL/);
    expect(() => parseConfig([...BASE, "--venue", "dex"], {})).toThrow(/phoenix or stub/);
    expect(() => parseConfig([...BASE, "--min-tip", "1.5"], {})).toThrow(ConfigError);
    expect(() => parseConfig([...BASE, "--interval", "10"], {})).toThrow(/at least 100/);
    expect(() => parseConfig([...BASE, "--program-id", "nope"], {})).toThrow(/not a valid address/);
    expect(() => parseConfig([...BASE, "--state-updates", "some"], {})).toThrow(/all, pullback/);
    expect(parseConfig(["--help"], {})).toBe("help");
  });
});

describe("loaders", () => {
  it("loads a Solana CLI keypair file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crank-"));
    const path = join(dir, "id.json");
    // The RFC 8032 test key 1: secret then public key.
    const secret = Buffer.from(
      "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      "hex",
    );
    const publicKey = Buffer.from(
      "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      "hex",
    );
    await writeFile(path, JSON.stringify([...secret, ...publicKey]));
    const signer = await loadKeypair(path);
    expect(signer.address).toBe("FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z");
    // The same bytes given inline, as a hosting platform's secret.
    const inline = await loadKeypair(JSON.stringify([...secret, ...publicKey]));
    expect(inline.address).toBe("FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z");
    await expect(loadKeypair("[1,2,3]")).rejects.toThrow(/64-byte/);

    await writeFile(path, "[1,2,3]");
    await expect(loadKeypair(path)).rejects.toThrow(/64-byte/);
    await expect(loadKeypair(join(dir, "missing.json"))).rejects.toThrow(/cannot read/);
  });

  it("loads saved Phoenix exchange keys", async () => {
    const fixture = fileURLToPath(
      new URL(
        "../../../programs/ramphub-perp/tests/fixtures/mainnet-exchange-keys.json",
        import.meta.url,
      ),
    );
    const keys = await loadExchangeKeys(fixture);
    expect(keys.globalConfig).toBe(PHOENIX_GLOBAL_CONFIG);
    expect(keys.globalTraderIndex.length).toBeGreaterThan(0);
  });
});
