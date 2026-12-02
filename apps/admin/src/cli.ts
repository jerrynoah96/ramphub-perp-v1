#!/usr/bin/env node
/**
 * ramphub-admin: deployer tooling. Every command simulates by default and
 * only sends with --send. Nothing here can move user funds: the program's
 * admin can only change the fee (capped), staleness, Flight routing and a
 * pause flag for new policies (DECISIONS.md D-015, D-019).
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  findAddressLookupTablePda,
  getCreateLookupTableInstructionAsync,
  getExtendLookupTableInstruction,
} from "@solana-program/address-lookup-table";
import {
  createKeyPairSignerFromBytes,
  address,
  createSolanaRpc,
  fetchAddressesForLookupTables,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  MAINNET_COLLATERAL,
  Onboarding,
  decodeConfig,
  decodeGlobalKeys,
  exchangeKeysFromView,
  exchangeKeysViewFromChain,
  PHOENIX_ENV,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_PROGRAM_ID,
  findConfigAddress,
  findOnboarderAddress,
  findProgramDataAddress,
  initializeConfigInstruction,
  perpMarketSlots,
  sendInstructions,
  setOnboarderSignerInstruction,
  simulateInstructions,
  splineAddress,
  updateConfigInstruction,
  venueLookupTableAddresses,
  verifyExchangeKeys,
  type Config,
  type ExchangeKeysView,
  type PhoenixExchangeKeys,
} from "@ramphub-perp/sdk";

import { configDiff, initializeParams, loadCluster, type Cluster } from "./cluster.js";
import { runSmoke } from "./smoke.js";
import { exportForSquads } from "./squads.js";

const USAGE = `ramphub-admin <command> --config config/<cluster>.json [--keypair <path>] [--send]

  show                  print the on-chain config next to the file's settings
  init-config           create the program config (keypair: the program's upgrade authority)
  update-config         write the file's config section (keypair: the config admin)
  set-onboarder         let the program's onboarder PDA co-sign Flight onboarding
                        (keypair: the Flight builder authority)

  For these three, --authority <Squads vault> replaces --keypair: the command
  simulates the transaction with the vault signing and prints it for Squads
  (Transaction Builder, "Import base58 encoded tx"). It never signs or sends.
  create-lookup-table   create the cluster's address lookup table (keypair pays and owns it)
  exchange-keys         print the Phoenix exchange keys read from the chain, in the API's shape
                        (PHOENIX_ENV=beta for Phoenix's beta, which has no API)
  smoke                 one small protected trade through open, step down, step up and close
                        (keypair: the trader; --usd <=20, default 10; --market SOL;
                        --onboarding api|delegated|flight|none, default api (Phoenix's
                        builder onboarding API); on mainnet --send also needs
                        --approve-usd <same amount>)

Without --send a command only simulates its transactions and prints the result.
`;

const print = (value: unknown) =>
  process.stdout.write(
    `${JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`,
  );

async function loadKeypair(path: string | undefined): Promise<KeyPairSigner> {
  if (!path) throw new Error("--keypair is required for this command");
  const bytes = JSON.parse(await readFile(path, "utf8")) as number[];
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
}

async function exchangeKeys(cluster: Cluster, rpc: Rpc<SolanaRpcApi>) {
  const source = cluster.file.phoenixExchangeKeys;
  const view = (
    /^https?:/.test(source)
      ? await (await fetch(source)).json()
      : JSON.parse(await readFile(source, "utf8"))
  ) as ExchangeKeysView;
  const keys = exchangeKeysFromView(view);
  const global = await rpc.getAccountInfo(keys.globalConfig, { encoding: "base64" }).send();
  if (!global.value) throw new Error("Phoenix global configuration not found on this cluster");
  const data = new Uint8Array(Buffer.from(global.value.data[0], "base64"));
  verifyExchangeKeys(keys, data);
  decodeGlobalKeys(data);
  return keys;
}

/** Orderbook and spline of each configured market symbol. */
async function marketKeys(cluster: Cluster, rpc: Rpc<SolanaRpcApi>, exchange: PhoenixExchangeKeys) {
  const map = await rpc.getAccountInfo(exchange.perpAssetMap, { encoding: "base64" }).send();
  if (!map.value) throw new Error("perp asset map not found");
  const markets = perpMarketSlots(new Uint8Array(Buffer.from(map.value.data[0], "base64")));
  return Promise.all(
    cluster.file.markets.map(async (symbol) => {
      const found = markets.find((m) => m.market.symbol === symbol);
      if (!found) throw new Error(`market ${symbol} is not in the perp asset map`);
      const orderbook = found.market.marketAccount;
      return { symbol, orderbook, spline: await splineAddress(orderbook) };
    }),
  );
}

async function readConfig(cluster: Cluster, rpc: Rpc<SolanaRpcApi>): Promise<Config | null> {
  const address = (await findConfigAddress(cluster.programId)).address;
  const { value } = await rpc.getAccountInfo(address, { encoding: "base64" }).send();
  return value ? decodeConfig(new Uint8Array(Buffer.from(value.data[0], "base64"))) : null;
}

async function submit(
  rpc: Rpc<SolanaRpcApi>,
  signer: KeyPairSigner,
  instructions: Instruction[],
  send: boolean,
): Promise<void> {
  if (!send) {
    const simulation = await simulateInstructions(rpc, signer, instructions);
    print({ simulated: true, ...simulation, logs: simulation.logs.slice(-12) });
    if (!simulation.ok) process.exitCode = 1;
    return;
  }
  print({ sent: await sendInstructions(rpc, signer, instructions) });
}

/**
 * The authority of an authority-signed command: a local keypair, or a Squads
 * vault (`--authority`) whose transaction is printed for the multisig.
 */
async function authority(values: {
  keypair?: string;
  authority?: string;
  send?: boolean;
}): Promise<{ address: Address; signer: KeyPairSigner | null }> {
  if (values.authority === undefined) {
    const signer = await loadKeypair(values.keypair);
    return { address: signer.address, signer };
  }
  if (values.keypair !== undefined || values.send) {
    throw new Error("--authority prints a transaction for the multisig; drop --keypair and --send");
  }
  return { address: address(values.authority), signer: null };
}

/** Sign locally (simulate or send), or print the transaction for Squads. */
async function run(
  rpc: Rpc<SolanaRpcApi>,
  by: { address: Address; signer: KeyPairSigner | null },
  instructions: Instruction[],
  send: boolean,
): Promise<void> {
  if (by.signer) return submit(rpc, by.signer, instructions, send);
  const exported = await exportForSquads(rpc, by.address, instructions);
  print({
    squads: "Transaction Builder → Add instruction → Import base58 encoded tx",
    ...exported,
  });
  if (!exported.simulation.ok) process.exitCode = 1;
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      keypair: { type: "string" },
      authority: { type: "string" },
      send: { type: "boolean", default: false },
      usd: { type: "string", default: "10" },
      market: { type: "string", default: "SOL" },
      onboarding: { type: "string", default: "api" },
      "approve-usd": { type: "string" },
    },
  });
  const command = positionals[0];
  if (!command || !values.config) {
    process.stdout.write(USAGE);
    process.exitCode = command ? 2 : 0;
    return;
  }
  const cluster = await loadCluster(values.config);
  const rpc = createSolanaRpc(cluster.file.rpcUrl);

  switch (command) {
    case "show": {
      const onChain = await readConfig(cluster, rpc);
      print({
        programId: cluster.programId,
        onChain,
        differences: onChain ? configDiff(onChain, cluster.update) : ["config not initialized"],
      });
      return;
    }
    case "init-config": {
      const by = await authority(values);
      const ix = await initializeConfigInstruction({
        admin: by.address,
        programData: (await findProgramDataAddress(cluster.programId)).address,
        params: initializeParams(cluster),
        programId: cluster.programId,
      });
      return run(rpc, by, [ix], values.send);
    }
    case "update-config": {
      const by = await authority(values);
      const onChain = await readConfig(cluster, rpc);
      if (!onChain) throw new Error("config not initialized; run init-config first");
      if (onChain.admin !== by.address) {
        throw new Error(`the config admin is ${onChain.admin}, not ${by.address}`);
      }
      print({ changes: configDiff(onChain, cluster.update) });
      const ix = await updateConfigInstruction({
        admin: by.address,
        params: cluster.update,
        programId: cluster.programId,
      });
      return run(rpc, by, [ix], values.send);
    }
    case "set-onboarder": {
      const by = await authority(values);
      const onboarder = (await findOnboarderAddress(cluster.programId)).address;
      print({ builderAuthority: by.address, onboarderSigner: onboarder });
      const ix = await setOnboarderSignerInstruction({
        builderAuthority: by.address,
        signer: onboarder,
      });
      return run(rpc, by, [ix], values.send);
    }
    case "smoke": {
      const owner = await loadKeypair(values.keypair);
      const onboarding = {
        api: "api" as const,
        delegated: Onboarding.Delegated,
        flight: Onboarding.Flight,
        none: Onboarding.None,
      }[values.onboarding ?? "api"];
      if (onboarding === undefined) {
        throw new Error("--onboarding is api, delegated, flight or none");
      }
      const exchange = await exchangeKeys(cluster, rpc);
      const lookupTables = cluster.lookupTable
        ? await fetchAddressesForLookupTables([cluster.lookupTable], rpc)
        : {};
      return runSmoke({
        rpc,
        cluster: cluster.file.cluster,
        programId: cluster.programId,
        owner,
        exchange,
        collateral: cluster.collateral ?? MAINNET_COLLATERAL,
        symbol: values.market ?? "SOL",
        usd: Number(values.usd),
        onboarding,
        onboardingApiUrl: cluster.file.onboardingApiUrl ?? "https://perp-api.phoenix.trade",
        lookupTables,
        send: values.send,
        approvedUsd: values["approve-usd"] === undefined ? null : Number(values["approve-usd"]),
        print,
      });
    }
    case "exchange-keys": {
      const read = async (a: Address) => {
        const { value } = await rpc.getAccountInfo(a, { encoding: "base64" }).send();
        if (!value) throw new Error(`${a} not found on this cluster`);
        return new Uint8Array(Buffer.from(value.data[0], "base64"));
      };
      const keys = decodeGlobalKeys(await read(PHOENIX_GLOBAL_CONFIG));
      const view = exchangeKeysViewFromChain(PHOENIX_GLOBAL_CONFIG, keys, {
        globalTraderIndex: await read(keys.globalTraderIndexHeader),
        activeTraderBuffer: await read(keys.activeTraderBufferHeader),
      });
      process.stderr.write(`Phoenix ${PHOENIX_ENV} (${PHOENIX_PROGRAM_ID})\n`);
      print(view);
      return;
    }
    case "create-lookup-table": {
      const signer = await loadKeypair(values.keypair);
      const exchange = await exchangeKeys(cluster, rpc);
      const markets = await marketKeys(cluster, rpc, exchange);
      const flight = cluster.update.flightEnabled
        ? {
            builderAuthority: cluster.update.flightBuilderAuthority,
            builderTraderAccount: cluster.update.flightBuilderTraderAccount,
          }
        : null;
      const addresses = await venueLookupTableAddresses({
        exchange,
        markets,
        flight,
        programId: cluster.programId,
      });
      const recentSlot = await rpc.getSlot({ commitment: "finalized" }).send();
      const [table] = await findAddressLookupTablePda({ authority: signer.address, recentSlot });
      print({ lookupTable: table, addresses: addresses.length });
      const create = await getCreateLookupTableInstructionAsync({
        authority: signer,
        payer: signer,
        recentSlot,
      });
      // Extensions are sent in chunks that fit a transaction.
      const extend = (chunk: Address[]) =>
        getExtendLookupTableInstruction({
          address: table,
          authority: signer,
          payer: signer,
          addresses: chunk,
        });
      if (!values.send) return submit(rpc, signer, [create], false);
      await submit(rpc, signer, [create, extend(addresses.slice(0, 20))], true);
      for (let i = 20; i < addresses.length; i += 25) {
        await submit(rpc, signer, [extend(addresses.slice(i, i + 25))], true);
      }
      print({ lookupTable: table, next: `put "lookupTable": "${table}" in ${values.config}` });
      return;
    }
    default:
      process.stdout.write(USAGE);
      process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
});
