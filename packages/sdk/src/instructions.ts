/**
 * Instruction builders. Account orders follow the doc comments of each
 * instruction in `programs/ramphub-perp/src/instructions`; the venue tail is
 * built by `phoenix.ts` (or `stub.ts` for the simulated venue).
 */

import { AccountRole, type AccountMeta, type Address, type Instruction } from "@solana/kit";

import { INSTRUCTION_DISCRIMINATORS, PROGRAM_ID } from "./constants";
import {
  encodeClosePolicy,
  encodePartialClose,
  encodeCreatePolicy,
  encodeInitializeConfig,
  encodeRebalance,
  encodeTopUpTips,
  encodeUpdateConfig,
  encodeUpdateCurve,
  type CreatePolicyParams,
  type CurveSettings,
  type InitializeConfigParams,
  type UpdateConfigParams,
  type VenueParams,
} from "./params";
import { findConfigAddress, findEventAuthorityAddress, findPolicyAddresses } from "./pda";
import { SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "./phoenix";

const BPF_LOADER_UPGRADEABLE = "BPFLoaderUpgradeab1e11111111111111111111111" as Address;

const meta = (address: Address, role: AccountRole): AccountMeta => ({ address, role });

function data(discriminator: Uint8Array, params: Uint8Array): Uint8Array {
  const out = new Uint8Array(discriminator.length + params.length);
  out.set(discriminator);
  out.set(params, discriminator.length);
  return out;
}

function instruction(programId: Address, accounts: AccountMeta[], bytes: Uint8Array): Instruction {
  return { programAddress: programId, accounts, data: bytes };
}

/** Venue tail plus the venue parameters it was built for (`null` = stub). */
export interface VenueAccounts {
  params: VenueParams | null;
  tail: AccountMeta[];
}

export async function initializeConfigInstruction(input: {
  admin: Address;
  programData: Address;
  params: InitializeConfigParams;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const config = (await findConfigAddress(programId)).address;
  return instruction(
    programId,
    [
      meta(input.admin, AccountRole.WRITABLE_SIGNER),
      meta(config, AccountRole.WRITABLE),
      meta(input.programData, AccountRole.READONLY),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
    ],
    data(INSTRUCTION_DISCRIMINATORS.initializeConfig, encodeInitializeConfig(input.params)),
  );
}

export async function updateConfigInstruction(input: {
  admin: Address;
  params: UpdateConfigParams;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const config = (await findConfigAddress(programId)).address;
  return instruction(
    programId,
    [meta(input.admin, AccountRole.READONLY_SIGNER), meta(config, AccountRole.WRITABLE)],
    data(INSTRUCTION_DISCRIMINATORS.updateConfig, encodeUpdateConfig(input.params)),
  );
}

export { BPF_LOADER_UPGRADEABLE };

export async function createPolicyInstruction(input: {
  owner: Address;
  ownerCollateral: Address;
  params: Omit<CreatePolicyParams, "venue">;
  venue: VenueAccounts;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const [config, eventAuthority, keys] = await Promise.all([
    findConfigAddress(programId),
    findEventAuthorityAddress(programId),
    findPolicyAddresses(input.owner, input.params.policyId, programId),
  ]);
  return instruction(
    programId,
    [
      meta(input.owner, AccountRole.WRITABLE_SIGNER),
      meta(config.address, AccountRole.READONLY),
      meta(keys.policy, AccountRole.WRITABLE),
      meta(keys.authority, AccountRole.READONLY),
      meta(keys.tipVault, AccountRole.WRITABLE),
      meta(input.ownerCollateral, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
      meta(TOKEN_PROGRAM_ID, AccountRole.READONLY),
      meta(eventAuthority.address, AccountRole.READONLY),
      meta(programId, AccountRole.READONLY),
      ...input.venue.tail,
    ],
    data(
      INSTRUCTION_DISCRIMINATORS.createPolicy,
      encodeCreatePolicy({ ...input.params, venue: input.venue.params }),
    ),
  );
}

export async function rebalanceInstruction(input: {
  caller: Address;
  policy: Address;
  authority: Address;
  tipVault: Address;
  venue: VenueAccounts;
  /** Save the observed state without trading (REVIEW.md L-4). */
  recordOnly?: boolean;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const [config, eventAuthority] = await Promise.all([
    findConfigAddress(programId),
    findEventAuthorityAddress(programId),
  ]);
  return instruction(
    programId,
    [
      meta(input.caller, AccountRole.WRITABLE_SIGNER),
      meta(config.address, AccountRole.READONLY),
      meta(input.policy, AccountRole.WRITABLE),
      meta(input.authority, AccountRole.READONLY),
      meta(input.tipVault, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
      meta(eventAuthority.address, AccountRole.READONLY),
      meta(programId, AccountRole.READONLY),
      ...input.venue.tail,
    ],
    data(
      INSTRUCTION_DISCRIMINATORS.rebalance,
      encodeRebalance({ venue: input.venue.params, recordOnly: input.recordOnly ?? false }),
    ),
  );
}

export async function updateCurveInstruction(input: {
  owner: Address;
  policy: Address;
  authority: Address;
  curve: CurveSettings;
  maxSlippageBps: number;
  tipLamports: bigint;
  venue: VenueAccounts;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const [config, eventAuthority] = await Promise.all([
    findConfigAddress(programId),
    findEventAuthorityAddress(programId),
  ]);
  return instruction(
    programId,
    [
      meta(input.owner, AccountRole.WRITABLE_SIGNER),
      meta(config.address, AccountRole.READONLY),
      meta(input.policy, AccountRole.WRITABLE),
      meta(input.authority, AccountRole.READONLY),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
      meta(eventAuthority.address, AccountRole.READONLY),
      meta(programId, AccountRole.READONLY),
      ...input.venue.tail,
    ],
    data(
      INSTRUCTION_DISCRIMINATORS.updateCurve,
      encodeUpdateCurve({
        curve: input.curve,
        maxSlippageBps: input.maxSlippageBps,
        tipLamports: input.tipLamports,
        venue: input.venue.params,
      }),
    ),
  );
}

export async function closePolicyInstruction(input: {
  owner: Address;
  policy: Address;
  authority: Address;
  ownerCollateral: Address;
  maxSlippageBps: number;
  venue: VenueAccounts;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const [config, eventAuthority] = await Promise.all([
    findConfigAddress(programId),
    findEventAuthorityAddress(programId),
  ]);
  return instruction(
    programId,
    [
      meta(input.owner, AccountRole.WRITABLE_SIGNER),
      meta(config.address, AccountRole.READONLY),
      meta(input.policy, AccountRole.WRITABLE),
      meta(input.authority, AccountRole.READONLY),
      meta(input.ownerCollateral, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
      meta(TOKEN_PROGRAM_ID, AccountRole.READONLY),
      meta(eventAuthority.address, AccountRole.READONLY),
      meta(programId, AccountRole.READONLY),
      ...input.venue.tail,
    ],
    data(
      INSTRUCTION_DISCRIMINATORS.closePolicy,
      encodeClosePolicy({ maxSlippageBps: input.maxSlippageBps, venue: input.venue.params }),
    ),
  );
}

/**
 * The owner takes out `shareBps` of the trade: that share of the position is
 * sold and that share of the money withdrawn to `ownerCollateral` (D-053).
 * Same accounts as `closePolicyInstruction`.
 */
export async function partialCloseInstruction(input: {
  owner: Address;
  policy: Address;
  authority: Address;
  ownerCollateral: Address;
  shareBps: number;
  maxSlippageBps: number;
  venue: VenueAccounts;
  programId?: Address;
}): Promise<Instruction> {
  const programId = input.programId ?? PROGRAM_ID;
  const [config, eventAuthority] = await Promise.all([
    findConfigAddress(programId),
    findEventAuthorityAddress(programId),
  ]);
  return instruction(
    programId,
    [
      meta(input.owner, AccountRole.WRITABLE_SIGNER),
      meta(config.address, AccountRole.READONLY),
      meta(input.policy, AccountRole.WRITABLE),
      meta(input.authority, AccountRole.READONLY),
      meta(input.ownerCollateral, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
      meta(TOKEN_PROGRAM_ID, AccountRole.READONLY),
      meta(eventAuthority.address, AccountRole.READONLY),
      meta(programId, AccountRole.READONLY),
      ...input.venue.tail,
    ],
    data(
      INSTRUCTION_DISCRIMINATORS.partialClose,
      encodePartialClose({
        shareBps: input.shareBps,
        maxSlippageBps: input.maxSlippageBps,
        venue: input.venue.params,
      }),
    ),
  );
}

/** Anyone can fund a policy's crank tips. */
export function topUpTipsInstruction(input: {
  funder: Address;
  policy: Address;
  tipVault: Address;
  amount: bigint;
  programId?: Address;
}): Instruction {
  return instruction(
    input.programId ?? PROGRAM_ID,
    [
      meta(input.funder, AccountRole.WRITABLE_SIGNER),
      meta(input.policy, AccountRole.READONLY),
      meta(input.tipVault, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
    ],
    data(INSTRUCTION_DISCRIMINATORS.topUpTips, encodeTopUpTips({ amount: input.amount })),
  );
}

/** The owner reclaims the unused tips after closing. */
export function withdrawTipsInstruction(input: {
  owner: Address;
  policy: Address;
  tipVault: Address;
  programId?: Address;
}): Instruction {
  return instruction(
    input.programId ?? PROGRAM_ID,
    [
      meta(input.owner, AccountRole.WRITABLE_SIGNER),
      meta(input.policy, AccountRole.READONLY),
      meta(input.tipVault, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM_ID, AccountRole.READONLY),
    ],
    data(INSTRUCTION_DISCRIMINATORS.withdrawTips, new Uint8Array()),
  );
}
