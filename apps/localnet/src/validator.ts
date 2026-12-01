/**
 * A `solana-test-validator` with either the simulated-venue build of the
 * program deployed as an upgradeable program (its upgrade authority may
 * initialize the config, as after a real deployment), or a saved set of
 * accounts that already holds the programs (the local Phoenix exchange).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createSolanaRpc, type Address } from "@solana/kit";
import { PROGRAM_ID } from "@ramphub-perp/sdk";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const STUB_PROGRAM_PATH = join(REPO_ROOT, "target/deploy-stub/ramphub_perp.so");

/** The pinned Agave release (scripts/install-solana.sh), else PATH. */
export function validatorBinary(): string {
  const pinned = join(REPO_ROOT, ".tools/solana-release/bin/solana-test-validator");
  return existsSync(pinned) ? pinned : "solana-test-validator";
}

export interface ValidatorOptions {
  ledgerDir: string;
  rpcPort?: number;
  /** Upgrade authority of the deployed program (the local admin). */
  upgradeAuthority?: Address;
  /** Load every account file in this directory instead of deploying. */
  accountDir?: string;
  /** Start at this slot (past the slots the saved accounts refer to). */
  warpSlot?: number;
  programPath?: string;
  programId?: Address;
  /** Wipe the ledger first. */
  reset?: boolean;
  log?: (line: string) => void;
}

export class LocalValidator {
  private constructor(
    private readonly child: ChildProcess,
    readonly rpcUrl: string,
    private readonly output: string[],
  ) {}

  static async start(options: ValidatorOptions): Promise<LocalValidator> {
    const programPath = options.programPath ?? STUB_PROGRAM_PATH;
    if (!options.accountDir && !existsSync(programPath)) {
      throw new Error(`${programPath} is missing; build it with scripts/test-program.sh`);
    }
    await mkdir(options.ledgerDir, { recursive: true });
    const rpcPort = options.rpcPort ?? 8899;
    const args = [
      "--ledger",
      options.ledgerDir,
      "--rpc-port",
      String(rpcPort),
      "--faucet-port",
      String(rpcPort + 1001),
      // The validator needs at least 26 dynamic ports.
      "--dynamic-port-range",
      `${rpcPort + 2000}-${rpcPort + 2040}`,
      "--gossip-port",
      String(rpcPort + 2041),
      "--bind-address",
      "127.0.0.1",
      "--quiet",
    ];
    if (options.accountDir) {
      args.push("--account-dir", options.accountDir);
    } else {
      if (!options.upgradeAuthority) throw new Error("upgradeAuthority is required");
      args.push(
        "--upgradeable-program",
        options.programId ?? PROGRAM_ID,
        programPath,
        options.upgradeAuthority,
      );
    }
    if (options.warpSlot !== undefined) args.push("--warp-slot", String(options.warpSlot));
    if (options.reset) args.push("--reset");
    const child = spawn(validatorBinary(), args, { stdio: ["ignore", "pipe", "pipe"] });
    const output: string[] = [];
    const capture = (chunk: Buffer) => {
      const text = chunk.toString();
      output.push(text);
      if (output.length > 50) output.shift();
      options.log?.(text);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    const rpcUrl = `http://127.0.0.1:${rpcPort}`;
    const validator = new LocalValidator(child, rpcUrl, output);
    await validator.waitUntilReady();
    return validator;
  }

  private async waitUntilReady(timeoutMs = 60_000): Promise<void> {
    const rpc = createSolanaRpc(this.rpcUrl);
    const deadline = Date.now() + timeoutMs;
    let exited: number | null = null;
    this.child.once("exit", (code) => (exited = code ?? -1));
    while (Date.now() < deadline) {
      if (exited !== null) {
        throw new Error(
          `solana-test-validator exited with ${exited}: ${this.output.join("").trim().slice(-500)}`,
        );
      }
      try {
        // A first block means the program and genesis accounts are in place.
        if ((await rpc.getSlot({ commitment: "confirmed" }).send()) > 0n) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    this.stop();
    throw new Error("solana-test-validator did not start in time");
  }

  stop(): void {
    if (this.child.exitCode === null) this.child.kill("SIGINT");
  }
}
