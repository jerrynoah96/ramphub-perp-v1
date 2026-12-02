/**
 * A throwaway cluster with the brief's fixture market for end-to-end tests:
 * $1 lots at $100, no fees, liquidation at zero equity, and a helper that
 * opens a policy on any curve.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createSolanaRpc,
  generateKeyPairSigner,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  computeUnitLimit,
  createPolicyInstruction,
  findPolicyAddresses,
  sendInstructions as send,
  stubVenue,
  type CurveSettings,
  type PolicyAddresses,
} from "@ramphub-perp/sdk";

import { airdrop, fund } from "./faucet.js";
import { PriceFeed } from "./prices.js";
import { bootstrap, type Deployment } from "./setup.js";
import { LocalValidator, STUB_PROGRAM_PATH, validatorBinary } from "./validator.js";

const USDC = 1_000_000n;

/**
 * `available`, or a thrown error when `RAMPHUB_REQUIRE_E2E=1` (CI): an
 * end-to-end suite may skip on a developer machine, never in CI.
 */
export function requireE2e(available: boolean, missing: string): boolean {
  if (!available && process.env.RAMPHUB_REQUIRE_E2E === "1") {
    throw new Error(`RAMPHUB_REQUIRE_E2E=1 but ${missing}`);
  }
  return available;
}

/** Whether the stub build and solana-test-validator are both available. */
export const localClusterAvailable = () =>
  requireE2e(
    existsSync(STUB_PROGRAM_PATH) &&
      spawnSync(validatorBinary(), ["--version"], { stdio: "ignore" }).status === 0,
    "the stub build (scripts/test-program.sh) or solana-test-validator is missing",
  );

export interface OpenedPolicy {
  owner: KeyPairSigner;
  keys: PolicyAddresses;
}

export interface FixtureCluster {
  rpc: Rpc<SolanaRpcApi>;
  rpcUrl: string;
  deployment: Deployment;
  admin: KeyPairSigner;
  feed: PriceFeed;
  /** A new funded owner opens policy 1 with `collateral` USDC on `curve`. */
  openPolicy(curve: CurveSettings, collateral?: bigint): Promise<OpenedPolicy>;
  /** A funded signer (for cranks). */
  signer(sol?: number): Promise<KeyPairSigner>;
  stop(): Promise<void>;
}

export async function startFixtureCluster(rpcPort: number): Promise<FixtureCluster> {
  const admin = await generateKeyPairSigner();
  const ledger = await mkdtemp(join(tmpdir(), "ramphub-ledger-"));
  const validator = await LocalValidator.start({
    ledgerDir: ledger,
    rpcPort,
    upgradeAuthority: admin.address,
    reset: true,
  });
  const rpc = createSolanaRpc(validator.rpcUrl);
  await airdrop(rpc, admin.address, 100);
  const deployment = await bootstrap({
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
  const market = deployment.markets[0]!;

  return {
    rpc,
    rpcUrl: validator.rpcUrl,
    deployment,
    admin,
    feed: new PriceFeed(rpc, deployment, admin),
    async signer(sol = 1) {
      const signer = await generateKeyPairSigner();
      await fund(rpc, deployment, admin, signer.address, { sol, usdc: 0 });
      return signer;
    },
    async openPolicy(curve, collateral = 100n * USDC) {
      const owner = await generateKeyPairSigner();
      const funded = await fund(rpc, deployment, admin, owner.address, { sol: 5, usdc: 1_000 });
      const keys = await findPolicyAddresses(owner.address, 1n);
      await send(rpc, owner, [
        computeUnitLimit(1_000_000),
        await createPolicyInstruction({
          owner: owner.address,
          ownerCollateral: funded.usdcAccount,
          params: {
            policyId: 1n,
            collateral,
            curve,
            maxSlippageBps: 100,
            tipLamports: 5_000n,
            tipDeposit: 100_000_000n,
            minEntryPrice: 0n,
            maxEntryPrice: 0n,
            // The simulated venue ignores the child subaccount.
            childSubaccount: 1,
          },
          venue: await stubVenue({
            market: market.address,
            authority: keys.authority,
            vault: market.vault,
          }),
        }),
      ]);
      return { owner, keys };
    },
    async stop() {
      validator.stop();
      await rm(ledger, { recursive: true, force: true });
    },
  };
}
