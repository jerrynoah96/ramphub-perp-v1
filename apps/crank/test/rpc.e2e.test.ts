/**
 * The crank over real JSON-RPC: a local validator running the stub-venue
 * program, a policy on the brief's fixture curve, the crank stepping it down
 * and recording the native floor. Needs `scripts/test-program.sh` (the stub
 * build) and solana-test-validator (`scripts/install-solana.sh`).
 */

import {
  localClusterAvailable,
  startFixtureCluster,
  type FixtureCluster,
  type OpenedPolicy,
} from "@ramphub-perp/localnet";
import { PolicyStatus, StepAction, decodePolicy } from "@ramphub-perp/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Crank } from "../src/crank.js";
import { StubMarketSource } from "../src/markets.js";
import { RpcChain } from "../src/rpcChain.js";
import { StubVenueBuilder } from "../src/venues.js";
import { fixtureCurve } from "./curves.js";

describe.skipIf(!localClusterAvailable())("crank over JSON-RPC against a local validator", () => {
  let cluster: FixtureCluster;
  let opened: OpenedPolicy;
  let crank: Crank;

  const policy = async () => {
    const { value } = await cluster.rpc
      .getAccountInfo(opened.keys.policy, { encoding: "base64", commitment: "confirmed" })
      .send();
    return decodePolicy(new Uint8Array(Buffer.from(value!.data[0], "base64")));
  };

  beforeAll(async () => {
    cluster = await startFixtureCluster(18_899);
    opened = await cluster.openPolicy(fixtureCurve);
    const chain = new RpcChain({ rpcUrl: cluster.rpcUrl, signer: await cluster.signer() });
    crank = new Crank(chain, {
      venue: new StubVenueBuilder(chain),
      markets: new StubMarketSource(chain),
      priorityFeeMicroLamports: 1_000n,
    });
  }, 120_000);

  afterAll(async () => {
    await cluster?.stop();
  });

  it("finds the policy and leaves it alone at the entry price", async () => {
    const report = await crank.tick();
    expect(report.active).toBe(1);
    expect(report.sent).toEqual([]);
    expect(report.failed).toEqual([]);
  });

  it("steps down, collects the tip and decodes the step from the transaction", async () => {
    await cluster.feed.set("FIX", 97);
    const report = await crank.tick();
    expect(report.failed).toEqual([]);
    expect(report.sent).toHaveLength(1);
    expect(report.sent[0]!.actions).toEqual([StepAction.StepDown]);
    expect(report.sent[0]!.tipPaid).toBe(5_000n);
    const after = await policy();
    expect(after.effectiveMultiplier).toBe(700);
    expect(after.positionBaseLots).toBe(505n);
  }, 60_000);

  it("records the native floor once the venue has fired it", async () => {
    const fired = await cluster.feed.set("FIX", 89);
    expect(fired).toHaveLength(1);
    const report = await crank.tick();
    expect(report.sent).toHaveLength(1);
    expect(report.sent[0]!.actions).toEqual([StepAction.FloorHit]);
    expect(report.sent[0]!.tipPaid).toBe(0n);
    expect((await policy()).status).toBe(PolicyStatus.Closing);
  }, 60_000);
});
