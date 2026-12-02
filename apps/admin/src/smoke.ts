/**
 * The smoke test (milestone 11): one small protected trade through every
 * step a real user goes through, on the cluster the config file names.
 *
 *   0. with `--onboarding api` (the default), Phoenix's builder onboarding
 *      API registers and enables the policy's parent trader, after the SDK
 *      checks what the wallet is asked to sign;
 *   1. open: `create_policy`, a 2x long with a stop 8% below and a
 *      take-profit 8% above, levels at -3% (1x) and +3% (3x);
 *   2. step down: `update_curve` lowers the starting leverage to 1.5x, which
 *      resizes the position with a reduce-only order and replaces the floor;
 *   3. step up: `update_curve` raises it to 2.5x (an increase order);
 *   4. a permissionless `rebalance` with nothing to do must be refused;
 *   5. close: `close_policy` sells everything and returns the USDC (retried
 *      while Phoenix's deposit cooldown holds it back);
 *   6. the tips come back with `withdraw_tips`.
 *
 * Steps 2 and 3 use the owner's curve edit rather than waiting for the
 * market to move, so the test is deterministic. Spending is capped at
 * MAX_SMOKE_USD, and on mainnet `--send` also needs `--approve-usd` equal to
 * the amount (BLOCKERS.md lists the exact command for the owner).
 */

import {
  address,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
  type AddressesByLookupTableAddress,
} from "@solana/kit";
import { validate, type CurveParams } from "@ramphub-perp/curve-math";
import {
  Onboarding,
  PolicyStatus,
  TransactionFailed,
  associatedTokenAddress,
  closePolicyInstruction,
  computeUnitLimit,
  createPolicyInstruction,
  decodeConfig,
  decodePolicy,
  findConfigAddress,
  findPolicyAddresses,
  chooseChildSubaccount,
  findPolicyVenueAddresses,
  buildRegisterIxs,
  checkOnboardingResponse,
  onboardThroughApi,
  perpMarketSlots,
  rebalanceInstruction,
  sendInstructions,
  simulateInstructions,
  splineAddress,
  updateCurveInstruction,
  venueParams,
  venueTail,
  withdrawTipsInstruction,
  type CollateralKeys,
  type CurveSettings,
  type PhoenixExchangeKeys,
  type PhoenixMarket,
  type VenueAccounts,
  type VenueTailInput,
} from "@ramphub-perp/sdk";

/** The most the smoke test may put in, in USD (the brief's limit). */
export const MAX_SMOKE_USD = 20;
/** Lamports kept for rent, fees and tips; most comes back. */
export const MIN_SMOKE_SOL = 0.1;
const COMPUTE_UNITS = 1_000_000;
const SLIPPAGE_BPS = 100;
const TIP_LAMPORTS = 5_000n;
const TIP_DEPOSIT = 1_000_000n;

export interface SmokeInput {
  rpc: Rpc<SolanaRpcApi>;
  cluster: string;
  programId: Address;
  owner: KeyPairSigner;
  exchange: PhoenixExchangeKeys;
  collateral: CollateralKeys;
  symbol: string;
  usd: number;
  /** `api`: Phoenix's builder onboarding API at `onboardingApiUrl` first. */
  onboarding: Onboarding | "api";
  onboardingApiUrl: string;
  lookupTables: AddressesByLookupTableAddress;
  send: boolean;
  /** `--approve-usd`: required to send on mainnet, must equal `usd`. */
  approvedUsd: number | null;
  print: (value: unknown) => void;
}

/** Refuse anything the smoke test must never do. */
export function checkSmokeLimits(
  input: Pick<SmokeInput, "cluster" | "usd" | "send" | "approvedUsd">,
) {
  if (!(input.usd > 0) || input.usd > MAX_SMOKE_USD) {
    throw new Error(`the smoke test puts in more than $0 and at most $${MAX_SMOKE_USD}`);
  }
  if (input.send && input.cluster.startsWith("mainnet") && input.approvedUsd !== input.usd) {
    throw new Error(
      `sending on ${input.cluster} spends real money: add --approve-usd ${input.usd} to confirm`,
    );
  }
}

/** The three curves of the test around `entry` (ticks), as CurveParams. */
export function smokeCurves(entry: bigint): {
  open: CurveParams;
  down: CurveParams;
  up: CurveParams;
} {
  const at = (pct: number) => (entry * BigInt(10_000 + pct * 100)) / 10_000n;
  const base: CurveParams = {
    side: "long",
    entryPrice: entry,
    startMultiplier: 200,
    stopPrice: at(-8),
    takeProfitPrice: at(8),
    checkpoints: [
      { price: at(-3), multiplier: 100 },
      { price: at(3), multiplier: 300 },
    ],
    recoveryBufferBps: 50,
    // Leverage changes only at marks (D-051).
    bandBps: 0,
    safetyMarginBps: 200,
    pullback: null,
  };
  return {
    open: base,
    down: { ...base, startMultiplier: 150 },
    up: { ...base, startMultiplier: 250 },
  };
}

function settings(params: CurveParams): CurveSettings {
  return {
    side: 0,
    startMultiplier: params.startMultiplier,
    stopPrice: params.stopPrice,
    takeProfitPrice: params.takeProfitPrice,
    checkpoints: params.checkpoints.map((c) => ({ price: c.price, multiplier: c.multiplier })),
    recoveryBufferBps: params.recoveryBufferBps,
    bandBps: params.bandBps,
    safetyMarginBps: params.safetyMarginBps,
    pullback: null,
  };
}

async function account(rpc: Rpc<SolanaRpcApi>, key: Address): Promise<Uint8Array | null> {
  const { value } = await rpc
    .getAccountInfo(key, { encoding: "base64", commitment: "confirmed" })
    .send();
  return value ? new Uint8Array(Buffer.from(value.data[0], "base64")) : null;
}

async function usdcBalance(rpc: Rpc<SolanaRpcApi>, tokenAccount: Address): Promise<number> {
  try {
    const { value } = await rpc
      .getTokenAccountBalance(tokenAccount, { commitment: "confirmed" })
      .send();
    return Number(value.uiAmountString ?? 0);
  } catch {
    return 0;
  }
}

export async function runSmoke(input: SmokeInput): Promise<void> {
  checkSmokeLimits(input);
  const { rpc, owner, exchange, collateral, print } = input;
  const amount = BigInt(Math.round(input.usd * 1_000_000));

  // Preconditions: the program is deployed and configured, the market is
  // live, the owner has the money.
  const configKey = (await findConfigAddress(input.programId)).address;
  const configData = await account(rpc, configKey);
  if (!configData)
    throw new Error(`no program config at ${configKey}: deploy and init-config first`);
  const config = decodeConfig(configData);
  if (config.newPoliciesPaused) throw new Error("new policies are paused in the program config");
  const map = await account(rpc, exchange.perpAssetMap);
  if (!map) throw new Error("Phoenix perp asset map not found");
  const found = perpMarketSlots(map).find((m) => m.market.symbol === input.symbol);
  if (!found) throw new Error(`market ${input.symbol} not found`);
  const market: PhoenixMarket = found.market;
  const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
  if (slot - market.markPriceSlot > config.maxPriceAgeSlots) {
    throw new Error(`the ${input.symbol} mark price is ${slot - market.markPriceSlot} slots old`);
  }
  const ownerUsdc = await associatedTokenAddress(owner.address, collateral.usdcMint);
  const usdcBefore = await usdcBalance(rpc, ownerUsdc);
  const { value: lamports } = await rpc
    .getBalance(owner.address, { commitment: "confirmed" })
    .send();
  const solBefore = Number(lamports) / 1e9;
  print({
    step: "preflight",
    cluster: input.cluster,
    owner: owner.address,
    market: input.symbol,
    markTicks: market.markPriceTicks,
    usd: input.usd,
    usdcBalance: usdcBefore,
    solBalance: solBefore,
    flight: config.flightEnabled,
    send: input.send,
  });
  if (usdcBefore < input.usd)
    throw new Error(`the owner has ${usdcBefore} USDC, needs ${input.usd}`);
  if (solBefore < MIN_SMOKE_SOL) throw new Error(`the owner needs at least ${MIN_SMOKE_SOL} SOL`);

  const risk = {
    maxMultiplier: Number(market.tier0MaxLeverage) * 100,
    maintenanceFactorBps: market.maintenanceFactorBps,
  };
  const curves = smokeCurves(market.markPriceTicks);
  for (const [name, params] of Object.entries(curves)) {
    const checked = validate(params, risk);
    if (!checked.ok)
      throw new Error(`the ${name} curve is unsafe on this market: ${checked.error.name}`);
  }

  const policyId = BigInt(Date.now());
  const keys = await findPolicyAddresses(owner.address, policyId, input.programId);
  // A random, unused child so it cannot be registered first (REVIEW.md H-2).
  const childSubaccount = await chooseChildSubaccount(
    keys.authority,
    async (address) => (await account(rpc, address)) !== null,
  );
  const traders = await findPolicyVenueAddresses(
    keys.authority,
    exchange,
    collateral,
    childSubaccount,
  );
  const marketKeys = {
    symbol: input.symbol,
    orderbook: market.marketAccount,
    spline: await splineAddress(market.marketAccount),
  };
  const flight = config.flightEnabled
    ? {
        builderAuthority: config.flightBuilderAuthority,
        builderTraderAccount: config.flightBuilderTraderAccount,
      }
    : null;
  const venue = async (funding: boolean, onboarding = Onboarding.None): Promise<VenueAccounts> => {
    const tailInput: VenueTailInput = {
      funding,
      exchange,
      market: marketKeys,
      traders,
      collateral,
      flight,
      onboarding,
    };
    return { params: venueParams(tailInput), tail: await venueTail(tailInput) };
  };
  const policy = async () => {
    const data = await account(rpc, keys.policy);
    return data ? decodePolicy(data) : null;
  };

  /** Simulate, then (with --send) send and report the policy afterwards. */
  const step = async (name: string, instructions: Parameters<typeof sendInstructions>[2]) => {
    const all = [computeUnitLimit(COMPUTE_UNITS), ...instructions];
    if (!input.send) {
      const simulation = await simulateInstructions(rpc, owner, all, [], input.lookupTables);
      print({
        step: name,
        simulated: true,
        ok: simulation.ok,
        units: simulation.unitsConsumed,
        logs: simulation.ok ? undefined : simulation.logs.slice(-10),
      });
      if (!simulation.ok) throw new Error(`${name} would fail`);
      return null;
    }
    const signature = await sendInstructions(rpc, owner, all, [], {
      lookupTables: input.lookupTables,
      timeoutMs: 90_000,
    });
    const after = await policy();
    print({
      step: name,
      signature,
      status: after ? PolicyStatus[after.status] : null,
      leverage: after ? after.effectiveMultiplier / 100 : null,
      baseLots: after?.positionBaseLots,
      equityUsd: after ? Number(after.lastEquity) / 1e6 : null,
    });
    return after;
  };

  // Phoenix's builder onboarding API registers and enables the parent trader
  // first; the program then attaches to it.
  if (input.onboarding === "api") {
    if (!input.send) {
      const built = await buildRegisterIxs(input.onboardingApiUrl, {
        traderAuthority: keys.authority,
        txFeePayer: owner.address,
        maxPositions: 32,
      });
      await checkOnboardingResponse(built, {
        traderAuthority: keys.authority,
        feePayer: owner.address,
      });
      print({
        step: "onboard (Phoenix API)",
        simulated: true,
        ok: true,
        instructions: built.instructions.length,
        onboarder: built.traderOnboarder,
      });
      print({
        plan: "checked the onboarding Phoenix's API would sign; opening needs the onboarded trader. Run again with --send (and --approve-usd on mainnet) to run every step.",
      });
      return;
    }
    const onboarded = await onboardThroughApi({
      rpc,
      apiUrl: input.onboardingApiUrl,
      traderAuthority: keys.authority,
      feePayer: owner,
    });
    for (let i = 0; i < 100 && !(await account(rpc, traders.parentTrader)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    print({
      step: "onboard (Phoenix API)",
      signature: onboarded.signature,
      trader: onboarded.traderPda,
    });
  }
  const [minEntryPrice, maxEntryPrice] = [
    (market.markPriceTicks * 99n) / 100n,
    (market.markPriceTicks * 101n) / 100n,
  ];
  await step("open", [
    await createPolicyInstruction({
      owner: owner.address,
      ownerCollateral: ownerUsdc,
      params: {
        policyId,
        collateral: amount,
        curve: settings(curves.open),
        maxSlippageBps: SLIPPAGE_BPS,
        tipLamports: TIP_LAMPORTS,
        tipDeposit: TIP_DEPOSIT,
        minEntryPrice,
        maxEntryPrice,
        childSubaccount,
      },
      venue: await venue(true, input.onboarding === "api" ? Onboarding.None : input.onboarding),
      programId: input.programId,
    }),
  ]);
  if (!input.send) {
    print({
      plan: "simulated the opening only; the later steps need the opened policy. Run again with --send (and --approve-usd on mainnet) to run all of them.",
    });
    return;
  }

  const edit = async (name: string, params: CurveParams) => {
    const before = await policy();
    const after = await step(name, [
      await updateCurveInstruction({
        owner: owner.address,
        policy: keys.policy,
        authority: keys.authority,
        curve: settings(params),
        maxSlippageBps: SLIPPAGE_BPS,
        tipLamports: TIP_LAMPORTS,
        venue: await venue(false),
        programId: input.programId,
      }),
    ]);
    if (!before || !after || after.effectiveMultiplier !== params.startMultiplier) {
      throw new Error(`${name}: leverage did not move to ${params.startMultiplier / 100}x`);
    }
  };
  await edit("step down", curves.down);
  await edit("step up", curves.up);

  // A rebalance with nothing to do is refused, so nobody can be paid for it.
  const noop = await simulateInstructions(
    rpc,
    owner,
    [
      computeUnitLimit(COMPUTE_UNITS),
      await rebalanceInstruction({
        caller: owner.address,
        policy: keys.policy,
        authority: keys.authority,
        tipVault: keys.tipVault,
        venue: await venue(false),
        programId: input.programId,
      }),
    ],
    [],
    input.lookupTables,
  );
  print({ step: "no-op rebalance refused", ok: !noop.ok });

  const close = async () =>
    step("close", [
      await closePolicyInstruction({
        owner: owner.address,
        policy: keys.policy,
        authority: keys.authority,
        ownerCollateral: ownerUsdc,
        maxSlippageBps: SLIPPAGE_BPS,
        venue: await venue(true),
        programId: input.programId,
      }),
    ]);
  await close();
  // Phoenix holds the collateral back during its deposit cooldown; collect it.
  for (let attempt = 0; attempt < 60; attempt++) {
    const balance = await usdcBalance(rpc, ownerUsdc);
    if (balance > usdcBefore - input.usd + 0.000001) break;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    try {
      await close();
    } catch (error) {
      if (!(error instanceof TransactionFailed)) throw error;
    }
  }
  await step("withdraw tips", [
    withdrawTipsInstruction({
      owner: owner.address,
      policy: keys.policy,
      tipVault: keys.tipVault,
      programId: input.programId,
    }),
  ]);

  const usdcAfter = await usdcBalance(rpc, ownerUsdc);
  const { value: lamportsAfter } = await rpc
    .getBalance(owner.address, { commitment: "confirmed" })
    .send();
  print({
    step: "done",
    policy: keys.policy,
    usdcSpent: Number((usdcBefore - usdcAfter).toFixed(6)),
    solSpent: Number((solBefore - Number(lamportsAfter) / 1e9).toFixed(6)),
  });
}

export { address };
