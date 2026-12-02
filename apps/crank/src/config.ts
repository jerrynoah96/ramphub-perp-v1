/**
 * Crank settings from command-line flags, falling back to environment
 * variables. The keypair is the crank operator's own fee payer; it never
 * holds or signs for anyone's funds (rebalance is permissionless).
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  address,
  createKeyPairSignerFromBytes,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import {
  PROGRAM_ID,
  exchangeKeysFromView,
  type ExchangeKeysView,
  type PhoenixExchangeKeys,
} from "@ramphub-perp/sdk";

import { DEFAULT_PLANNER_OPTIONS, type PlannerOptions } from "./planner.js";

export const PHOENIX_EXCHANGE_KEYS_URL = "https://perp-api.phoenix.trade/v1/view/exchange/keys";

export type VenueKind = "phoenix" | "stub";

export interface CrankConfig {
  rpcUrl: string;
  keypairPath: string;
  venue: VenueKind;
  /** Phoenix exchange keys: a JSON file or URL with the API's keys view. */
  exchangeSource: string;
  programId: Address;
  lookupTables: Address[];
  planner: PlannerOptions;
  priorityFeeMicroLamports: bigint;
  intervalMs: number;
  dryRun: boolean;
  once: boolean;
}

export const USAGE = `ramphub-crank: rebalance Ramphub Perp policies and collect their tips

Options (environment variable in brackets):
  --rpc <url>              Solana JSON-RPC endpoint [RAMPHUB_RPC_URL]
  --keypair <path>         the crank operator's own fee-payer keypair file, or its JSON bytes [RAMPHUB_CRANK_KEYPAIR]
  --venue <phoenix|stub>   exchange the program was built for (default phoenix) [RAMPHUB_VENUE]
  --exchange <file|url>    Phoenix exchange keys (default the Phoenix API) [RAMPHUB_PHOENIX_EXCHANGE]
  --program-id <address>   program to crank (default ${PROGRAM_ID}) [RAMPHUB_PROGRAM_ID]
  --lookup-tables <a,b>    address lookup tables to compress transactions [RAMPHUB_LOOKUP_TABLES]
  --min-tip <lamports>     skip resizes paying less than this (default ${DEFAULT_PLANNER_OPTIONS.minTipLamports}) [RAMPHUB_MIN_TIP]
  --priority-fee <micro>   priority fee in micro-lamports per compute unit (default 0) [RAMPHUB_PRIORITY_FEE]
  --state-updates <mode>   tip-free state updates: all | pullback | none (default ${DEFAULT_PLANNER_OPTIONS.stateUpdates}) [RAMPHUB_STATE_UPDATES]
  --max-per-tick <n>       policies handled per pass (default ${DEFAULT_PLANNER_OPTIONS.maxPerTick}) [RAMPHUB_MAX_PER_TICK]
  --interval <ms>          pause between passes (default 2000) [RAMPHUB_INTERVAL_MS]
  --dry-run                simulate only, never send [RAMPHUB_DRY_RUN=1]
  --once                   run a single pass and exit
  --help                   show this help
`;

export class ConfigError extends Error {}

function integer(name: string, value: string, min = 0n): bigint {
  if (!/^\d+$/.test(value)) throw new ConfigError(`${name} must be a whole number, got "${value}"`);
  const parsed = BigInt(value);
  if (parsed < min) throw new ConfigError(`${name} must be at least ${min}`);
  return parsed;
}

function addressOf(name: string, value: string): Address {
  try {
    return address(value);
  } catch {
    throw new ConfigError(`${name} is not a valid address: "${value}"`);
  }
}

/** Parse flags and environment. Throws `ConfigError` with a readable message. */
export function parseConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): CrankConfig | "help" {
  const { values } = parseArgs({
    args: argv,
    options: {
      rpc: { type: "string" },
      keypair: { type: "string" },
      venue: { type: "string" },
      exchange: { type: "string" },
      "program-id": { type: "string" },
      "lookup-tables": { type: "string" },
      "min-tip": { type: "string" },
      "priority-fee": { type: "string" },
      "state-updates": { type: "string" },
      "max-per-tick": { type: "string" },
      interval: { type: "string" },
      "dry-run": { type: "boolean" },
      once: { type: "boolean" },
      help: { type: "boolean" },
    },
    strict: true,
  });
  if (values.help) return "help";

  const rpcUrl = values.rpc ?? env.RAMPHUB_RPC_URL;
  if (!rpcUrl) throw new ConfigError("set --rpc or RAMPHUB_RPC_URL");
  const keypairPath = values.keypair ?? env.RAMPHUB_CRANK_KEYPAIR;
  if (!keypairPath) throw new ConfigError("set --keypair or RAMPHUB_CRANK_KEYPAIR");

  const venue = values.venue ?? env.RAMPHUB_VENUE ?? "phoenix";
  if (venue !== "phoenix" && venue !== "stub") {
    throw new ConfigError(`--venue must be phoenix or stub, got "${venue}"`);
  }
  const stateUpdates =
    values["state-updates"] ?? env.RAMPHUB_STATE_UPDATES ?? DEFAULT_PLANNER_OPTIONS.stateUpdates;
  if (stateUpdates !== "all" && stateUpdates !== "pullback" && stateUpdates !== "none") {
    throw new ConfigError(`--state-updates must be all, pullback or none, got "${stateUpdates}"`);
  }
  const programIdText = values["program-id"] ?? env.RAMPHUB_PROGRAM_ID;
  const tables = values["lookup-tables"] ?? env.RAMPHUB_LOOKUP_TABLES ?? "";
  const minTip = values["min-tip"] ?? env.RAMPHUB_MIN_TIP;
  const maxPerTick = values["max-per-tick"] ?? env.RAMPHUB_MAX_PER_TICK;

  return {
    rpcUrl,
    keypairPath,
    venue,
    exchangeSource: values.exchange ?? env.RAMPHUB_PHOENIX_EXCHANGE ?? PHOENIX_EXCHANGE_KEYS_URL,
    programId: programIdText ? addressOf("--program-id", programIdText) : PROGRAM_ID,
    lookupTables: tables
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => addressOf("--lookup-tables", t)),
    planner: {
      ...DEFAULT_PLANNER_OPTIONS,
      stateUpdates,
      ...(minTip === undefined ? {} : { minTipLamports: integer("--min-tip", minTip) }),
      ...(maxPerTick === undefined
        ? {}
        : { maxPerTick: Number(integer("--max-per-tick", maxPerTick, 1n)) }),
    },
    priorityFeeMicroLamports: integer(
      "--priority-fee",
      values["priority-fee"] ?? env.RAMPHUB_PRIORITY_FEE ?? "0",
    ),
    intervalMs: Number(
      integer("--interval", values.interval ?? env.RAMPHUB_INTERVAL_MS ?? "2000", 100n),
    ),
    dryRun: values["dry-run"] ?? env.RAMPHUB_DRY_RUN === "1",
    once: values.once ?? false,
  };
}

/**
 * A Solana CLI keypair file (a JSON array of 64 bytes), or that array itself
 * (a hosting platform's secret variable, where there is no file to mount).
 */
export async function loadKeypair(path: string): Promise<KeyPairSigner> {
  const inline = path.trim().startsWith("[");
  const name = inline ? "the keypair given inline" : path;
  let bytes: unknown;
  try {
    bytes = JSON.parse(inline ? path : await readFile(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`cannot read ${name}: ${(error as Error).message}`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b))) {
    throw new ConfigError(`${name} is not a Solana keypair (64-byte JSON array)`);
  }
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes as number[]));
}

/** Phoenix exchange keys from a saved JSON file or an HTTP(S) URL. */
export async function loadExchangeKeys(source: string): Promise<PhoenixExchangeKeys> {
  let view: ExchangeKeysView;
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source);
    if (!response.ok) {
      throw new ConfigError(`cannot fetch exchange keys from ${source}: HTTP ${response.status}`);
    }
    view = (await response.json()) as ExchangeKeysView;
  } else {
    try {
      view = JSON.parse(await readFile(source, "utf8")) as ExchangeKeysView;
    } catch (error) {
      throw new ConfigError(`cannot read exchange keys ${source}: ${(error as Error).message}`);
    }
  }
  try {
    return exchangeKeysFromView(view);
  } catch (error) {
    throw new ConfigError(
      `exchange keys from ${source} are malformed: ${(error as Error).message}`,
    );
  }
}
