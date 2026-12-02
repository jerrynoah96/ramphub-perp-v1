/**
 * The crank against the real program (stub-venue build) in LiteSVM: open a
 * policy, move the price, let the crank step it down and record the native
 * floor. Build the program first with `scripts/test-program.sh`.
 */

import { address, generateKeyPairSigner, type Address, type KeyPairSigner } from "@solana/kit";
import { beforeEach, describe, expect, it } from "vitest";
import {
  PolicyStatus,
  computeUnitLimit,
  StepAction,
  createPolicyInstruction,
  decodePolicy,
  findPolicyAddresses,
  getAddressEncoderBytes,
  initializeConfigInstruction,
  stubInitMarketInstruction,
  stubMarketAddress,
  stubSetPriceInstruction,
  stubTraderAddress,
  stubTriggerInstruction,
  stubVaultAuthority,
  stubVenue,
  updateConfigInstruction,
  type PolicyAddresses,
} from "./sdk.js";

import { Crank } from "../src/crank.js";
import { DEFAULT_PLANNER_OPTIONS } from "../src/planner.js";
import { StubMarketSource } from "../src/markets.js";
import { StubVenueBuilder, type VenueBuilder } from "../src/venues.js";
import { fixtureCurve, ticks } from "./curves.js";
import { Bench, SvmChain, TOKEN_PROGRAM, stubProgramAvailable } from "./svm.js";

const USDC = 1_000_000n;
const SYSTEM = address("11111111111111111111111111111111");

function mintData(authority: Address, decimals: number): Uint8Array {
  const data = new Uint8Array(82);
  new DataView(data.buffer).setUint32(0, 1, true);
  data.set(getAddressEncoderBytes(authority), 4);
  data[44] = decimals;
  data[45] = 1;
  return data;
}

function tokenAccountData(mint: Address, owner: Address, amount: bigint): Uint8Array {
  const data = new Uint8Array(165);
  data.set(getAddressEncoderBytes(mint), 0);
  data.set(getAddressEncoderBytes(owner), 32);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  data[108] = 1;
  return data;
}

interface World {
  bench: Bench;
  admin: KeyPairSigner;
  market: Address;
  keys: PolicyAddresses;
  crank: Crank;
  chain: SvmChain;
}

async function world(): Promise<World> {
  const bench = new Bench();
  const admin = await bench.signer();
  const programData = await bench.setUpgradeAuthority(admin.address);
  await bench.send(
    [
      await initializeConfigInstruction({
        admin: admin.address,
        programData,
        params: {
          maxPriceAgeSlots: 25n,
          flightFeeBps: 0,
          flightEnabled: false,
          flightBuilderAuthority: SYSTEM,
          flightBuilderTraderAccount: SYSTEM,
        },
      }),
    ],
    [admin],
  );

  const mint = (await generateKeyPairSigner()).address;
  bench.setAccount(mint, TOKEN_PROGRAM, mintData(admin.address, 6));
  const market = await stubMarketAddress(1n);
  const vault = (await generateKeyPairSigner()).address;
  bench.setAccount(
    vault,
    TOKEN_PROGRAM,
    tokenAccountData(mint, await stubVaultAuthority(market), 1_000_000n * USDC),
  );
  await bench.send(
    [
      await stubInitMarketInstruction({
        admin: admin.address,
        vault,
        collateralMint: mint,
        params: {
          marketId: 1n,
          markPrice: ticks(100),
          tickSize: 100n,
          baseLotDecimals: 2,
          maxMultiplier: 2_000,
          maintenanceFactorBps: 0,
          feePpm: 0,
          assetId: 0,
          liquidityCapLots: 0n,
        },
      }),
    ],
    [admin],
  );

  const owner = await bench.signer();
  const ownerUsdc = (await generateKeyPairSigner()).address;
  bench.setAccount(ownerUsdc, TOKEN_PROGRAM, tokenAccountData(mint, owner.address, 1_000n * USDC));
  const keys = await findPolicyAddresses(owner.address, 1n);
  await bench.send(
    [
      computeUnitLimit(1_000_000),
      await createPolicyInstruction({
        owner: owner.address,
        ownerCollateral: ownerUsdc,
        params: {
          policyId: 1n,
          collateral: 100n * USDC,
          curve: fixtureCurve,
          maxSlippageBps: 100,
          tipLamports: 5_000n,
          tipDeposit: 100_000_000n,
          minEntryPrice: 0n,
          maxEntryPrice: 0n,
          // The simulated venue ignores the child subaccount.
          childSubaccount: 1,
        },
        venue: await stubVenue({ market, authority: keys.authority, vault }),
      }),
    ],
    [owner],
  );

  const chain = new SvmChain(bench, await bench.signer());
  const crank = new Crank(chain, {
    venue: new StubVenueBuilder(chain),
    markets: new StubMarketSource(chain),
  });
  return { bench, admin, market, keys, crank, chain };
}

async function setPrice(w: World, usd: number) {
  w.bench.advance();
  await w.bench.send(
    [stubSetPriceInstruction({ admin: w.admin.address, market: w.market, markPrice: ticks(usd) })],
    [w.admin],
  );
}

function policy(w: World) {
  const account = w.bench.svm.getAccount(w.keys.policy);
  if (!account.exists) throw new Error("policy missing");
  return decodePolicy(new Uint8Array(account.data));
}

describe.skipIf(!stubProgramAvailable())("crank against the program", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  it("does nothing while the price is unchanged", async () => {
    const report = await w.crank.tick();
    expect(report.active).toBe(1);
    expect(report.due).toBe(0);
    expect(report.sent).toHaveLength(0);
  });

  it("steps down at the first adverse checkpoint and collects the tip", async () => {
    await setPrice(w, 97);
    const report = await w.crank.tick();
    expect(report.failed).toEqual([]);
    expect(report.sent).toHaveLength(1);
    expect(report.sent[0]!.actions).toEqual([StepAction.StepDown]);
    expect(report.sent[0]!.tipPaid).toBe(5_000n);
    const after = policy(w);
    expect(after.effectiveMultiplier).toBe(700);
    expect(after.positionBaseLots).toBe(505n);

    // Same slot: the program allows one resize per slot, the crank waits.
    const again = await w.crank.tick();
    expect(again.sent).toHaveLength(0);
  });

  it("walks the whole down path in order", async () => {
    for (const [usd, multiplier] of [
      [97, 700],
      [95, 500],
      [92, 300],
    ] as const) {
      await setPrice(w, usd);
      const report = await w.crank.tick();
      expect(report.sent).toHaveLength(1);
      expect(policy(w).effectiveMultiplier).toBe(multiplier);
    }
  });

  it("records the native floor after the venue fires it", async () => {
    await setPrice(w, 89);
    await w.bench.send(
      [
        stubTriggerInstruction({
          caller: w.admin.address,
          market: w.market,
          trader: await stubTraderAddress(w.keys.authority),
        }),
      ],
      [w.admin],
    );
    const report = await w.crank.tick();
    expect(report.sent).toHaveLength(1);
    expect(report.sent[0]!.actions).toEqual([StepAction.FloorHit]);
    expect(report.sent[0]!.tipPaid).toBe(0n);
    expect(policy(w).status).toBe(PolicyStatus.Closing);
    // Nothing left for the crank afterwards.
    expect((await w.crank.tick()).active).toBe(0);
  });

  it("steps down without Flight when the Flight route fails", async () => {
    // Enable Flight, and make every Flight-routed transaction fail as with an
    // unregistered builder; the crank retries straight to the venue.
    await w.bench.send(
      [
        await updateConfigInstruction({
          admin: w.admin.address,
          params: {
            maxPriceAgeSlots: 25n,
            flightFeeBps: 0,
            flightEnabled: true,
            flightBuilderAuthority: SYSTEM,
            flightBuilderTraderAccount: SYSTEM,
            newPoliciesPaused: false,
          },
        }),
      ],
      [w.admin],
    );
    const stub = new StubVenueBuilder(w.chain);
    const routed: boolean[] = [];
    const venue: VenueBuilder = {
      position: (p, a) => stub.position(p, a),
      async trading(p, a, config) {
        routed.push(config.flightEnabled);
        const accounts = await stub.trading(p, a);
        if (!config.flightEnabled) return accounts;
        const broken = await generateKeyPairSigner();
        return {
          ...accounts,
          tail: [{ ...accounts.tail[0]!, address: broken.address }, ...accounts.tail.slice(1)],
        };
      },
    };
    const logs: Record<string, unknown>[] = [];
    const crank = new Crank(w.chain, {
      venue,
      markets: new StubMarketSource(w.chain),
      log: (entry) => logs.push(entry),
    });
    await setPrice(w, 97);
    const report = await crank.tick();
    expect(report.failed).toEqual([]);
    expect(report.sent[0]!.actions).toEqual([StepAction.StepDown]);
    expect(routed).toEqual([true, false]);
    expect(logs.some((l) => l.event === "flight_bypassed")).toBe(true);
  });

  it("records the peak without trading when the venue refuses the resize", async () => {
    // The resize transaction fails (as when Phoenix refuses an increase); the
    // crank saves the state with a record-only call, which pays no tip and
    // leaves the step up due (REVIEW.md L-4).
    const stub = new StubVenueBuilder(w.chain);
    let calls = 0;
    const venue: VenueBuilder = {
      position: (p, a) => stub.position(p, a),
      async trading(p, a) {
        calls += 1;
        const accounts = await stub.trading(p, a);
        if (calls > 1) return accounts;
        const broken = await generateKeyPairSigner();
        return {
          ...accounts,
          tail: [{ ...accounts.tail[0]!, address: broken.address }, ...accounts.tail.slice(1)],
        };
      },
    };
    const logs: Record<string, unknown>[] = [];
    const crank = new Crank(w.chain, {
      venue,
      markets: new StubMarketSource(w.chain),
      planner: { ...DEFAULT_PLANNER_OPTIONS, stateUpdates: "all" },
      log: (entry) => logs.push(entry),
    });
    await setPrice(w, 103);
    const report = await crank.tick();
    expect(report.failed).toHaveLength(1);
    expect(report.sent[0]!.actions).toEqual([StepAction.PeakUpdate]);
    expect(report.sent[0]!.tipPaid).toBe(0n);
    expect(logs.some((l) => l.event === "record_only")).toBe(true);
    expect(policy(w).peakPrice).toBe(ticks(103));
    expect(policy(w).effectiveMultiplier).toBe(1000);

    // The step up is still due and the next tick makes it.
    const next = await w.crank.tick();
    expect(next.sent[0]!.actions).toEqual([StepAction.StepUp]);
    expect(policy(w).effectiveMultiplier).toBe(1200);
  });

  it("does not record state the planner would not record", async () => {
    const stub = new StubVenueBuilder(w.chain);
    let calls = 0;
    const venue: VenueBuilder = {
      position: (p, a) => stub.position(p, a),
      async trading(p, a) {
        calls += 1;
        const accounts = await stub.trading(p, a);
        const broken = await generateKeyPairSigner();
        return {
          ...accounts,
          tail: [{ ...accounts.tail[0]!, address: broken.address }, ...accounts.tail.slice(1)],
        };
      },
    };
    // Default planner: state updates only for policies with pullback, and
    // the fixture policy has none.
    const crank = new Crank(w.chain, { venue, markets: new StubMarketSource(w.chain) });
    await setPrice(w, 103);
    const report = await crank.tick();
    expect(report.failed).toHaveLength(1);
    expect(report.sent).toEqual([]);
    expect(calls).toBe(1);
  });

  it("dry run simulates without sending", async () => {
    const dry = new Crank(w.chain, {
      venue: new StubVenueBuilder(w.chain),
      markets: new StubMarketSource(w.chain),
      dryRun: true,
    });
    await setPrice(w, 97);
    const report = await dry.tick();
    expect(report.simulatedOnly).toEqual([w.keys.policy]);
    expect(policy(w).effectiveMultiplier).toBe(1000);
  });
});
