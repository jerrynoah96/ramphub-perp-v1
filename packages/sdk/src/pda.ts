/** Program-derived addresses of the Ramphub Perp program. */

import { getProgramDerivedAddress, type Address } from "@solana/kit";

import { addressBytes } from "./codec";
import { PROGRAM_ID, SEEDS } from "./constants";

export function u64Seed(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

async function pda(seeds: (string | Uint8Array)[], programId: Address = PROGRAM_ID) {
  const [address, bump] = await getProgramDerivedAddress({ programAddress: programId, seeds });
  return { address, bump: bump as number };
}

export const findConfigAddress = (programId?: Address) => pda([SEEDS.config], programId);

export const findPolicyAddress = (owner: Address, policyId: bigint, programId?: Address) =>
  pda([SEEDS.policy, addressBytes(owner), u64Seed(policyId)], programId);

export const findAuthorityAddress = (policy: Address, programId?: Address) =>
  pda([SEEDS.authority, addressBytes(policy)], programId);

export const findTipVaultAddress = (policy: Address, programId?: Address) =>
  pda([SEEDS.tipVault, addressBytes(policy)], programId);

export const findEventAuthorityAddress = (programId?: Address) =>
  pda([SEEDS.eventAuthority], programId);

export const findOnboarderAddress = (programId?: Address) => pda([SEEDS.onboarder], programId);

/** Every program PDA of one policy. */
export interface PolicyAddresses {
  policy: Address;
  authority: Address;
  tipVault: Address;
}

/**
 * A fresh policy id: 64 random bits, never 0. The id fixes the policy's
 * authority and so its child trader's address; an id anyone can predict,
 * such as a timestamp, lets them register that trader first and block the
 * open (REVIEW.md H-2, D-062).
 */
export function newPolicyId(): bigint {
  const bytes = new BigUint64Array(1);
  do {
    globalThis.crypto.getRandomValues(bytes);
  } while (bytes[0] === 0n);
  return bytes[0]!;
}

export async function findPolicyAddresses(
  owner: Address,
  policyId: bigint,
  programId?: Address,
): Promise<PolicyAddresses> {
  const policy = (await findPolicyAddress(owner, policyId, programId)).address;
  const [authority, tipVault] = await Promise.all([
    findAuthorityAddress(policy, programId),
    findTipVaultAddress(policy, programId),
  ]);
  return { policy, authority: authority.address, tipVault: tipVault.address };
}

const BPF_LOADER_UPGRADEABLE_ID = "BPFLoaderUpgradeab1e11111111111111111111111" as Address;

/** The program's programdata account; its upgrade authority may initialize the config. */
export const findProgramDataAddress = (programId: Address = PROGRAM_ID) =>
  pda([addressBytes(programId)], BPF_LOADER_UPGRADEABLE_ID);
