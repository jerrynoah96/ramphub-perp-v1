/**
 * The indexer against a local validator: it picks up a new policy, its
 * opening step and a permissionless step down, and serves them over its API.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  localClusterAvailable,
  startFixtureCluster,
  type FixtureCluster,
  type OpenedPolicy,
} from "@ramphub-perp/localnet";
import {
  StepAction,
  computeUnitLimit,
  rebalanceInstruction,
  sendInstructions,
  stepFromJson,
  stubVenue,
  type StepJson,
} from "@ramphub-perp/sdk";
import type { Signature } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { route } from "../src/api.js";
import { Store } from "../src/db.js";
import { Indexer } from "../src/indexer.js";

const ticks = (usd: number) => BigInt(Math.round(usd * 100));

describe.skipIf(!localClusterAvailable())("indexer against a local validator", () => {
  let cluster: FixtureCluster;
  let opened: OpenedPolicy;
  let store: Store;
  let indexer: Indexer;

  beforeAll(async () => {
    cluster = await startFixtureCluster(19_899);
    opened = await cluster.openPolicy({
      side: 0,
      startMultiplier: 1000,
      stopPrice: ticks(90),
      takeProfitPrice: ticks(110),
      checkpoints: [
        { price: ticks(97), multiplier: 700 },
        { price: ticks(95), multiplier: 500 },
        { price: ticks(103), multiplier: 1200 },
      ],
      recoveryBufferBps: 0,
      bandBps: 0,
      safetyMarginBps: 200,
      pullback: null,
    });
    store = new Store(join(await mkdtemp(join(tmpdir(), "indexer-")), "e2e.sqlite"));
    indexer = new Indexer(cluster.rpc, store);
  }, 120_000);

  afterAll(async () => {
    store?.close();
    await cluster?.stop();
  });

  const steps = () =>
    (
      route(store, "GET", new URL(`http://localhost/policies/${opened.keys.policy}/steps`))
        .body as StepJson[]
    ).map(stepFromJson);

  it("indexes the new policy and its opening step", async () => {
    const report = await indexer.sync();
    expect(report.policies).toBe(1);
    expect(report.newSteps).toBe(1);
    const mine = route(
      store,
      "GET",
      new URL(`http://localhost/policies?owner=${opened.owner.address}`),
    ).body as { address: string }[];
    expect(mine.map((p) => p.address)).toEqual([opened.keys.policy]);
    expect(steps().map((s) => s.action)).toEqual([StepAction.Open]);
  }, 60_000);

  it("adds a permissionless step down exactly once", async () => {
    await cluster.feed.set("FIX", 97);
    const caller = await cluster.signer();
    const market = cluster.deployment.markets[0]!;
    await sendInstructions(cluster.rpc, caller, [
      computeUnitLimit(1_000_000),
      await rebalanceInstruction({
        caller: caller.address,
        policy: opened.keys.policy,
        authority: opened.keys.authority,
        tipVault: opened.keys.tipVault,
        venue: await stubVenue({ market: market.address, authority: opened.keys.authority }),
      }),
    ]);
    expect((await indexer.sync()).newSteps).toBe(1);
    expect((await indexer.sync()).newSteps).toBe(0);
    const recorded = steps();
    expect(recorded.map((s) => s.action)).toEqual([StepAction.Open, StepAction.StepDown]);
    const down = recorded[1]!;
    expect(down.multiplierBefore).toBe(1000);
    expect(down.multiplierAfter).toBe(700);
    expect(down.tipPaid).toBe(5_000n);
    expect(down.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  }, 60_000);

  it("recovers when the RPC no longer knows the saved cursor", async () => {
    // A well-formed signature of a transaction the cluster never saw.
    const unknown = "5".repeat(64) as Signature;
    store.setCursor(opened.keys.policy, unknown);
    const report = await indexer.sync();
    expect(report.failed).toEqual([]);
    expect(report.newSteps).toBe(0);
    expect(store.cursor(opened.keys.policy)).not.toBe(unknown);
    expect(steps().map((s) => s.action)).toEqual([StepAction.Open, StepAction.StepDown]);
  }, 60_000);
});
