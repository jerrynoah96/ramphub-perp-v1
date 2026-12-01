import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Config } from "@ramphub-perp/sdk";
import { describe, expect, it } from "vitest";

import { configDiff, initializeParams, parseCluster, type ClusterFile } from "../src/cluster.js";

const mainnet = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../config/mainnet.json", import.meta.url)), "utf8"),
) as ClusterFile;
const BUILDER = "3mh1ZsBkotTWHGaHkPQLaVBqi43s9EnPuQK9Qxm2P3bD";
const NONE = "11111111111111111111111111111111";

const withConfig = (config: Partial<ClusterFile["config"]>): ClusterFile => ({
  ...mainnet,
  config: { ...mainnet.config, ...config },
});

describe("cluster files", () => {
  it("parses the mainnet file with Flight off", () => {
    const cluster = parseCluster(mainnet);
    expect(cluster.update).toEqual({
      maxPriceAgeSlots: 25n,
      flightFeeBps: 0,
      flightEnabled: false,
      flightBuilderAuthority: NONE,
      flightBuilderTraderAccount: NONE,
      newPoliciesPaused: false,
    });
    expect(initializeParams(cluster)).not.toHaveProperty("newPoliciesPaused");
    expect(cluster.lookupTable).toBeNull();
  });

  it("rejects settings the program would refuse, naming the field", () => {
    expect(() => parseCluster(withConfig({ flightFeeBps: 11 }))).toThrow(
      /flightFeeBps must be 0 to 10/,
    );
    expect(() => parseCluster(withConfig({ maxPriceAgeSlots: 0 }))).toThrow(/maxPriceAgeSlots/);
    expect(() => parseCluster(withConfig({ flightEnabled: true }))).toThrow(/B-003/);
    expect(() => parseCluster(withConfig({ flightBuilderAuthority: "nope" }))).toThrow(
      /flightBuilderAuthority is not a valid address/,
    );
  });

  it("enables Flight once the builder accounts are filled in", () => {
    const cluster = parseCluster(
      withConfig({
        flightEnabled: true,
        flightFeeBps: 5,
        flightBuilderAuthority: BUILDER,
        flightBuilderTraderAccount: BUILDER,
      }),
    );
    expect(cluster.update.flightEnabled).toBe(true);
    expect(cluster.update.flightBuilderAuthority).toBe(BUILDER);
  });

  it("lists what update-config would change", () => {
    const cluster = parseCluster(withConfig({ flightFeeBps: 5 }));
    const onChain = {
      ...cluster.update,
      flightFeeBps: 0,
      newPoliciesPaused: true,
    } as unknown as Config;
    expect(configDiff(onChain, cluster.update)).toEqual([
      "flightFeeBps: 0 -> 5",
      "newPoliciesPaused: true -> false",
    ]);
  });
});
