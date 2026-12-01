/**
 * The crank over real JSON-RPC: a local validator running the stub-venue
 * program, a policy on the brief's fixture curve, the crank stepping it down
 * and recording the native floor. Needs `scripts/test-program.sh` (the stub
 * build) and solana-test-validator (`scripts/install-solana.sh`).
 */

import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { createSolanaRpc, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import {
  PriceFeed,
  LocalValidator,
  STUB_PROGRAM_PATH,
  airdrop,
  bootstrap,
  fund,
  send,
  validatorBinary,
  type Deployment,
} from "@ramphub-perp/localnet";
import {
  PolicyStatus,
  StepAction,
  createPolicyInstruction,
  decodePolicy,
  findPolicyAddresses,
  stubVenue,
  type PolicyAddresses,
} from "@ramphub-perp/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Crank, computeUnitLimit } from "../src/crank.js";
import { StubMarketSource } from "../src/markets.js";
import { RpcChain } from "../src/rpcChain.js";
import { StubVenueBuilder } from "../src/venues.js";
import { fixtureCurve } from "./curves.js";

const PORT = 18_899;
const USDC = 1_000_000n;

const validatorAvailable =
  existsSync(STUB_PROGRAM_PATH) &&
  spawnSync(validatorBinary(), ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!validatorAvailable)("crank over JSON-RPC against a local validator", () => {
  let validator: LocalValidator;
  let ledger: string;
  let deployment: Deployment;
  let admin: KeyPairSigner;
  let feed: PriceFeed;
  let keys: PolicyAddresses;
  let crank: Crank;
  let chain: RpcChain;
  const rpc = createSolanaRpc(`http://127.0.0.1:${PORT}`);

  const policy = async () => {
    const { value } = await rpc
      .getAccountInfo(keys.policy, { encoding: "base64", commitment: "confirmed" })
      .send();
    return decodePolicy(new Uint8Array(Buffer.from(value!.data[0], "base64")));
  };

  beforeAll(async () => {
    admin = await generateKeyPairSigner();
    ledger = await mkdtemp(join(tmpdir(), "ramphub-ledger-"));
    validator = await LocalValidator.start({
      ledgerDir: ledger,
      rpcPort: PORT,
      upgradeAuthority: admin.address,
      reset: true,
    });
    await airdrop(rpc, admin.address, 100);
    // The fixture market: $1 lots at $100, no fees, liquidation at zero equity.
    deployment = await bootstrap({
      rpc,
      rpcUrl: validator.rpcUrl,
      admin,
      markets: [
        {
          symbol: "FIX",
          marketId: 7n,
          assetId: 0,
          priceUsd: 100,
          tickSize: 100n,
          baseLotDecimals: 2,
          maxLeverage: 20,
          maintenanceFactorBps: 0,
          takerFeePpm: 0,
        },
      ],
    });
    feed = new PriceFeed(rpc, deployment, admin);
    const market = deployment.markets[0]!;

    const owner = await generateKeyPairSigner();
    const funded = await fund(rpc, deployment, admin, owner.address, { sol: 5, usdc: 1_000 });
    keys = await findPolicyAddresses(owner.address, 1n);
    await send(rpc, owner, [
      computeUnitLimit(1_000_000),
      await createPolicyInstruction({
        owner: owner.address,
        ownerCollateral: funded.usdcAccount,
        params: {
          policyId: 1n,
          collateral: 100n * USDC,
          curve: fixtureCurve,
          maxSlippageBps: 100,
          tipLamports: 5_000n,
          tipDeposit: 100_000_000n,
          minEntryPrice: 0n,
          maxEntryPrice: 0n,
        },
        venue: await stubVenue({
          market: market.address,
          authority: keys.authority,
          vault: market.vault,
        }),
      }),
    ]);

    const operator = await generateKeyPairSigner();
    await fund(rpc, deployment, admin, operator.address, { sol: 1, usdc: 0 });
    chain = new RpcChain({ rpcUrl: validator.rpcUrl, signer: operator });
    crank = new Crank(chain, {
      venue: new StubVenueBuilder(chain),
      markets: new StubMarketSource(chain),
      priorityFeeMicroLamports: 1_000n,
    });
  }, 120_000);

  afterAll(async () => {
    validator?.stop();
    if (ledger) await rm(ledger, { recursive: true, force: true });
  });

  it("finds the policy and leaves it alone at the entry price", async () => {
    const report = await crank.tick();
    expect(report.active).toBe(1);
    expect(report.sent).toEqual([]);
    expect(report.failed).toEqual([]);
  });

  it("steps down, collects the tip and decodes the step from the transaction", async () => {
    await feed.set("FIX", 97);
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
    const fired = await feed.set("FIX", 89);
    expect(fired).toHaveLength(1);
    const report = await crank.tick();
    expect(report.sent).toHaveLength(1);
    expect(report.sent[0]!.actions).toEqual([StepAction.FloorHit]);
    expect(report.sent[0]!.tipPaid).toBe(0n);
    expect((await policy()).status).toBe(PolicyStatus.Closing);
  }, 60_000);
});
