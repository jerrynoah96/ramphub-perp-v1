/**
 * The simulated venue of the `stub-venue` program build (tests and local
 * demos only; never deployed). Mirrors `programs/ramphub-perp/src/venue/stub.rs`.
 */

import { AccountRole, type AccountMeta, type Address, type Instruction } from "@solana/kit";
import { getProgramDerivedAddress } from "@solana/kit";

import { BorshWriter, ByteReader, addressBytes, bytesEqual } from "./codec.js";
import { ACCOUNT_DISCRIMINATORS, INSTRUCTION_DISCRIMINATORS, PROGRAM_ID } from "./constants.js";
import type { VenueAccounts } from "./instructions.js";
import { u64Seed } from "./pda.js";
import { SYSTEM_PROGRAM_ID } from "./phoenix.js";

async function pda(seeds: (string | Uint8Array)[], programId: Address) {
  return (await getProgramDerivedAddress({ programAddress: programId, seeds }))[0];
}

export const stubMarketAddress = (marketId: bigint, programId: Address = PROGRAM_ID) =>
  pda(["stub_market", u64Seed(marketId)], programId);

export const stubTraderAddress = (authority: Address, programId: Address = PROGRAM_ID) =>
  pda(["stub_trader", addressBytes(authority)], programId);

export const stubVaultAuthority = (market: Address, programId: Address = PROGRAM_ID) =>
  pda(["stub_vault", addressBytes(market)], programId);

export interface StubMarketParams {
  marketId: bigint;
  markPrice: bigint;
  tickSize: bigint;
  baseLotDecimals: number;
  maxMultiplier: number;
  maintenanceFactorBps: number;
  feePpm: number;
  assetId: number;
  liquidityCapLots: bigint;
}

function data(discriminator: Uint8Array, params: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + params.length);
  out.set(discriminator);
  out.set(params, 8);
  return out;
}

export async function stubInitMarketInstruction(input: {
  admin: Address;
  vault: Address;
  collateralMint: Address;
  params: StubMarketParams;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const p = input.params;
  const bytes = new BorshWriter()
    .u64(p.marketId)
    .u64(p.markPrice)
    .u64(p.tickSize)
    .u8(p.baseLotDecimals & 0xff)
    .u32(p.maxMultiplier)
    .u16(p.maintenanceFactorBps)
    .u32(p.feePpm)
    .u32(p.assetId)
    .u64(p.liquidityCapLots)
    .toBytes();
  return {
    programAddress: programId,
    accounts: [
      { address: input.admin, role: AccountRole.WRITABLE_SIGNER },
      { address: await stubMarketAddress(p.marketId, programId), role: AccountRole.WRITABLE },
      { address: input.vault, role: AccountRole.READONLY },
      { address: input.collateralMint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: data(INSTRUCTION_DISCRIMINATORS.stubInitMarket, bytes),
  };
}

export function stubSetPriceInstruction(input: {
  admin: Address;
  market: Address;
  markPrice: bigint;
  priceSlot?: bigint | null;
  programId?: Address;
}): Instruction {
  const bytes = new BorshWriter()
    .u64(input.markPrice)
    .option(input.priceSlot ?? null, (w, slot) => w.u64(slot))
    .toBytes();
  return {
    programAddress: input.programId ?? PROGRAM_ID,
    accounts: [
      { address: input.admin, role: AccountRole.READONLY_SIGNER },
      { address: input.market, role: AccountRole.WRITABLE },
    ],
    data: data(INSTRUCTION_DISCRIMINATORS.stubSetPrice, bytes),
  };
}

/** Fire a crossed native stop or take-profit, as Phoenix's executor would. */
export function stubTriggerInstruction(input: {
  caller: Address;
  market: Address;
  trader: Address;
  programId?: Address;
}): Instruction {
  return {
    programAddress: input.programId ?? PROGRAM_ID,
    accounts: [
      { address: input.caller, role: AccountRole.READONLY_SIGNER },
      { address: input.market, role: AccountRole.READONLY },
      { address: input.trader, role: AccountRole.WRITABLE },
    ],
    data: data(INSTRUCTION_DISCRIMINATORS.stubTrigger, new Uint8Array()),
  };
}

export async function stubVenue(input: {
  market: Address;
  authority: Address;
  /** Funding mode (create, close) needs the market vault. */
  vault?: Address;
  programId?: Address;
}): Promise<VenueAccounts> {
  const programId = input.programId ?? PROGRAM_ID;
  const tail: AccountMeta[] = [
    { address: input.market, role: AccountRole.WRITABLE },
    { address: await stubTraderAddress(input.authority, programId), role: AccountRole.WRITABLE },
  ];
  if (input.vault) {
    tail.push(
      { address: input.vault, role: AccountRole.WRITABLE },
      {
        address: await stubVaultAuthority(input.market, programId),
        role: AccountRole.READONLY,
      },
    );
  }
  return { params: null, tail };
}

export interface StubMarket {
  admin: Address;
  collateralMint: Address;
  vault: Address;
  marketId: bigint;
  markPrice: bigint;
  priceSlot: bigint;
  tickSize: bigint;
  liquidityCapLots: bigint;
  feePpm: number;
  maxMultiplier: number;
  assetId: number;
  maintenanceFactorBps: number;
  baseLotDecimals: number;
}

export function decodeStubMarket(bytes: Uint8Array): StubMarket {
  if (
    bytes.length !== 168 ||
    !bytesEqual(bytes.subarray(0, 8), ACCOUNT_DISCRIMINATORS.stubMarket)
  ) {
    throw new Error("not a stub market");
  }
  const r = new ByteReader(bytes);
  return {
    admin: r.address(8),
    collateralMint: r.address(40),
    vault: r.address(72),
    marketId: r.u64(104),
    markPrice: r.u64(112),
    priceSlot: r.u64(120),
    tickSize: r.u64(128),
    liquidityCapLots: r.u64(136),
    feePpm: r.u32(144),
    maxMultiplier: r.u32(148),
    assetId: r.u32(152),
    maintenanceFactorBps: r.u16(156),
    baseLotDecimals: r.i8(160),
  };
}

/** Signed position of a stub trader in base lots. */
export function stubTraderBaseLots(bytes: Uint8Array): bigint {
  if (
    bytes.length !== 128 ||
    !bytesEqual(bytes.subarray(0, 8), ACCOUNT_DISCRIMINATORS.stubTrader)
  ) {
    throw new Error("not a stub trader");
  }
  return new ByteReader(bytes).i64(80);
}
