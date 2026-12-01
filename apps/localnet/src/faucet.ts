/** Fund a wallet on the local cluster with SOL and mock USDC. */

import { getTransferSolInstruction } from "@solana-program/system";
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getMintToInstruction,
} from "@solana-program/token";
import {
  lamports,
  type Address,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";

import type { Deployment } from "./setup.js";
import { send } from "./tx.js";

const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface FundResult {
  wallet: Address;
  usdcAccount: Address;
  sol: number;
  usdc: number;
}

/**
 * Send `sol` from the admin and mint `usdc` into the wallet's associated USDC
 * account (`mintAuthority` defaults to the admin).
 */
export async function fund(
  rpc: Rpc<SolanaRpcApi>,
  deployment: Pick<Deployment, "usdcMint" | "usdcDecimals">,
  admin: KeyPairSigner,
  wallet: Address,
  amounts: { sol?: number; usdc?: number } = {},
  mintAuthority: KeyPairSigner = admin,
): Promise<FundResult> {
  const sol = amounts.sol ?? 10;
  const usdc = amounts.usdc ?? 1_000;
  if (sol > 0) {
    // The admin pays, so the faucet works without the validator's faucet port.
    await send(rpc, admin, [
      getTransferSolInstruction({
        source: admin,
        destination: wallet,
        amount: lamports(BigInt(Math.round(sol * 1e9))),
      }),
    ]);
  }
  const [usdcAccount] = await findAssociatedTokenPda({
    owner: wallet,
    mint: deployment.usdcMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const atoms = BigInt(Math.round(usdc * 10 ** deployment.usdcDecimals));
  await send(rpc, admin, [
    await getCreateAssociatedTokenIdempotentInstructionAsync({
      payer: admin,
      owner: wallet,
      mint: deployment.usdcMint,
    }),
    ...(atoms > 0n
      ? [
          getMintToInstruction({
            mint: deployment.usdcMint,
            token: usdcAccount,
            mintAuthority,
            amount: atoms,
          }),
        ]
      : []),
  ]);
  return { wallet, usdcAccount, sol, usdc };
}

/** Airdrop from the validator's own faucet (used once, to fund the admin). */
export async function airdrop(rpc: Rpc<SolanaRpcApi>, wallet: Address, sol: number) {
  const signature = await rpc
    .requestAirdrop(wallet, lamports(BigInt(sol) * LAMPORTS_PER_SOL), { commitment: "confirmed" })
    .send();
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0]?.confirmationStatus;
    if (status === "confirmed" || status === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`airdrop to ${wallet} was not confirmed`);
}
