import {
  AccountRole,
  address,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  type Blockhash,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { findProgramDataAddress, initializeConfigInstruction, PROGRAM_ID } from "@ramphub-perp/sdk";

import { encodeForSquads } from "../src/squads.js";

const NONE = address("11111111111111111111111111111111");
const vault = address("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
const blockhash = {
  blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
  lastValidBlockHeight: 1n,
};

async function initConfig() {
  return initializeConfigInstruction({
    admin: vault,
    programData: (await findProgramDataAddress(PROGRAM_ID)).address,
    params: {
      maxPriceAgeSlots: 25n,
      flightFeeBps: 0,
      flightEnabled: false,
      flightBuilderAuthority: NONE,
      flightBuilderTraderAccount: NONE,
    },
    programId: PROGRAM_ID,
  });
}

describe("transactions for a Squads vault", () => {
  it("is a legacy message with the vault as fee payer and only signer", async () => {
    const ix = await initConfig();
    const out = encodeForSquads(vault, [ix], blockhash);
    const bytes = getBase58Encoder().encode(out.base58);
    // A versioned message starts with 0x80 | version; a legacy one with the
    // number of signers.
    expect(bytes[0]! & 0x80).toBe(0);
    const message = getCompiledTransactionMessageDecoder().decode(bytes);
    if (message.version !== "legacy") throw new Error(`version ${message.version}`);
    expect(message.header.numSignerAccounts).toBe(1);
    expect(message.staticAccounts[0]).toBe(vault);
    expect(message.lifetimeToken).toBe(blockhash.blockhash);
    expect(message.instructions).toHaveLength(1);
    expect(Uint8Array.from(message.instructions[0]!.data!)).toEqual(Uint8Array.from(ix.data!));
    expect(message.staticAccounts[message.instructions[0]!.programAddressIndex]).toBe(PROGRAM_ID);

    // The listed roles match the instruction's.
    expect(out.accounts.filter((a) => a.signer).map((a) => a.address)).toEqual([vault]);
    for (const meta of ix.accounts!) {
      const listed = out.accounts.find((a) => a.address === meta.address)!;
      const writable =
        meta.role === AccountRole.WRITABLE || meta.role === AccountRole.WRITABLE_SIGNER;
      expect(listed.writable).toBe(writable);
    }
  });

  it("refuses an instruction another key would have to sign", async () => {
    const ix = await initializeConfigInstruction({
      admin: address("BPFLoaderUpgradeab1e11111111111111111111111"),
      programData: (await findProgramDataAddress(PROGRAM_ID)).address,
      params: {
        maxPriceAgeSlots: 25n,
        flightFeeBps: 0,
        flightEnabled: false,
        flightBuilderAuthority: NONE,
        flightBuilderTraderAccount: NONE,
      },
      programId: PROGRAM_ID,
    });
    expect(() => encodeForSquads(vault, [ix], blockhash)).toThrow(/only the vault can/);
  });
});
