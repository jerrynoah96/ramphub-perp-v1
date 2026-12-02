#!/usr/bin/env node
/**
 * ramphub-localnet: a local cluster running the program against either the
 * simulated venue or a local Phoenix exchange (Phoenix's real programs,
 * mirrored from Phoenix's live market).
 *
 *   up      start the validator, bootstrap it, serve the control API and keep
 *           prices fresh until Ctrl-C (state in .localnet/)
 *   fund    send SOL and mock USDC to a wallet
 *   price   set a market's price, e.g. `price SOL 142.5`
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  address,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  generateKeyPairSigner,
  writeKeyPairSigner,
  type KeyPairSigner,
} from "@solana/kit";

import { airdrop, fund } from "./faucet.js";
import {
  LocalOnboardingApi,
  PhoenixFeed,
  PhoenixMirror,
  createVenueLookupTable,
  loadKey,
  phoenixDeployment,
  readManifest,
  snapshotPhoenix,
  type PhoenixDeployment,
} from "./phoenix.js";
import { PhoenixLive } from "./phoenixLive.js";
import { PriceFeed } from "./prices.js";
import { startControlServer } from "./server.js";
import { DEFAULT_MARKETS, bootstrap, livePrices, type Deployment } from "./setup.js";
import { LocalValidator, REPO_ROOT } from "./validator.js";

const STATE_DIR = join(REPO_ROOT, ".localnet");
const ADMIN_PATH = join(STATE_DIR, "admin.json");
const DEPLOYMENT_PATH = join(STATE_DIR, "deployment.json");
/** The local Phoenix exchange: account files, keys, manifest. */
const PHOENIX_DIR = join(STATE_DIR, "phoenix");
/** Phoenix exchange keys in the API's shape, for the crank (`--exchange`). */
const EXCHANGE_PATH = join(STATE_DIR, "exchange.json");
/** `ramphub-admin` cluster file for the local Phoenix exchange. */
const CLUSTER_PATH = join(STATE_DIR, "cluster.json");

const USAGE = `ramphub-localnet <command> [options]

  up [--venue stub|phoenix] [--port 8899] [--control-port 8788] [--keep] [--live] [--noise <bps>]
                                                    start and bootstrap (--venue phoenix runs Phoenix's
                                                    real programs mirrored from its live market;
                                                    --keep reuses the ledger;
                                                    --live follows Phoenix's mark price until a
                                                    market is set by hand; --noise random-walks
                                                    prices instead, for offline use)
  fund <wallet> [--sol 10] [--usdc 1000]            fund a wallet
  price <SYMBOL> <usd>                              set a market price (cluster must be up)
`;

const log = (entry: Record<string, unknown>) =>
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), ...entry }, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    )}\n`,
  );

async function loadAdmin(): Promise<KeyPairSigner> {
  const bytes = JSON.parse(await readFile(ADMIN_PATH, "utf8")) as number[];
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
}

async function loadDeployment(): Promise<Deployment> {
  if (!existsSync(DEPLOYMENT_PATH)) throw new Error("no local cluster; run `up` first");
  return JSON.parse(await readFile(DEPLOYMENT_PATH, "utf8")) as Deployment;
}

async function up(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      venue: { type: "string", default: "stub" },
      port: { type: "string", default: "8899" },
      "control-port": { type: "string", default: "8788" },
      keep: { type: "boolean", default: false },
      interval: { type: "string", default: "2000" },
      noise: { type: "string", default: "0" },
      live: { type: "boolean", default: false },
    },
  });
  if (values.venue === "phoenix") return upPhoenix(values);
  if (values.venue !== "stub") throw new Error(`--venue must be stub or phoenix`);
  const rpcPort = Number(values.port);
  const keep = values.keep && existsSync(DEPLOYMENT_PATH) && existsSync(ADMIN_PATH);
  await mkdir(STATE_DIR, { recursive: true });
  if (!keep) {
    // Only this command's own state; other tools keep logs and keys here too.
    for (const path of [join(STATE_DIR, "ledger"), ADMIN_PATH, DEPLOYMENT_PATH]) {
      await rm(path, { recursive: true, force: true });
    }
  }

  // A throwaway local key: program upgrade authority, admin, mint authority.
  let admin: KeyPairSigner;
  if (keep) {
    admin = await loadAdmin();
  } else {
    admin = await generateKeyPairSigner(true);
    await writeKeyPairSigner(admin, ADMIN_PATH);
  }

  const validator = await LocalValidator.start({
    ledgerDir: join(STATE_DIR, "ledger"),
    rpcPort,
    upgradeAuthority: admin.address,
    reset: !keep,
  });
  const rpc = createSolanaRpc(validator.rpcUrl);
  log({ event: "validator", rpcUrl: validator.rpcUrl });

  let deployment: Deployment;
  if (keep) {
    deployment = await loadDeployment();
  } else {
    await airdrop(rpc, admin.address, 1_000);
    const live = await livePrices(DEFAULT_MARKETS.map((m) => m.symbol));
    deployment = await bootstrap({
      rpc,
      rpcUrl: validator.rpcUrl,
      admin,
      markets: DEFAULT_MARKETS.map((m) => ({ ...m, priceUsd: live.get(m.symbol) ?? m.priceUsd })),
    });
    await writeFile(DEPLOYMENT_PATH, `${JSON.stringify(deployment, null, 2)}\n`);
  }
  log({ event: "deployment", path: DEPLOYMENT_PATH, usdcMint: deployment.usdcMint });

  const feed = new PriceFeed(rpc, deployment, admin, (event) => log({ ...event }), {
    noiseBps: Number(values.noise),
    // Phoenix's mark price on every refresh; a slow answer skips one refresh.
    ...(values.live ? { live: (symbols: string[]) => livePrices(symbols, 1_500) } : {}),
  });
  feed.start(Number(values.interval));
  const controlPort = Number(values["control-port"]);
  const server = await startControlServer(
    {
      deployment,
      feed,
      fund: (wallet, amounts) => fund(rpc, deployment, admin, wallet, amounts),
    },
    controlPort,
  );
  log({ event: "ready", control: `http://127.0.0.1:${controlPort}`, rpc: validator.rpcUrl });

  const shutdown = () => {
    feed.stop();
    server.close();
    validator.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

/** `up --venue phoenix`: the local Phoenix exchange. */
async function upPhoenix(values: {
  port?: string;
  "control-port"?: string;
  keep?: boolean;
  interval?: string;
}) {
  const rpcPort = Number(values.port ?? 8899);
  const keep = Boolean(values.keep) && existsSync(join(PHOENIX_DIR, "manifest.json"));
  await mkdir(STATE_DIR, { recursive: true });
  if (!keep) {
    for (const path of [
      join(STATE_DIR, "ledger"),
      ADMIN_PATH,
      DEPLOYMENT_PATH,
      EXCHANGE_PATH,
      CLUSTER_PATH,
    ]) {
      await rm(path, { recursive: true, force: true });
    }
    log({ event: "snapshot", dir: PHOENIX_DIR });
    await snapshotPhoenix(PHOENIX_DIR);
  }
  const manifest = await readManifest(PHOENIX_DIR);
  const validator = await LocalValidator.start({
    ledgerDir: join(STATE_DIR, "ledger"),
    rpcPort,
    accountDir: join(PHOENIX_DIR, "accounts"),
    warpSlot: manifest.snapshotSlot + 100,
    reset: !keep,
  });
  const rpc = createSolanaRpc(validator.rpcUrl);
  log({ event: "validator", rpcUrl: validator.rpcUrl });

  // The local admin pays SOL; the fixture payer is the fake USDC mint authority.
  const admin = await loadKey(PHOENIX_DIR, "ramphub-admin");
  const mintAuthority = await loadKey(PHOENIX_DIR, "payer");
  const deployment = await phoenixDeployment(rpc, validator.rpcUrl, PHOENIX_DIR);
  deployment.lookupTable = await createVenueLookupTable(rpc, admin, deployment);
  const onboarding = new LocalOnboardingApi(
    rpc,
    validator.rpcUrl,
    PHOENIX_DIR,
    await loadKey(PHOENIX_DIR, "phoenix-onboarder"),
  );
  // Phoenix's builder onboarding API, played by the control API.
  const controlPort = Number(values["control-port"] ?? 8788);
  deployment.onboardingApiUrl = `http://127.0.0.1:${controlPort}`;
  await writeFile(DEPLOYMENT_PATH, `${JSON.stringify(deployment, null, 2)}\n`);
  await writeFile(EXCHANGE_PATH, `${JSON.stringify(deployment.exchange, null, 2)}\n`);
  // The admin tooling's cluster file, so `ramphub-admin smoke` can rehearse here.
  await writeFile(
    CLUSTER_PATH,
    `${JSON.stringify(
      {
        cluster: "localnet",
        rpcUrl: validator.rpcUrl,
        programId: deployment.programId,
        phoenixExchangeKeys: EXCHANGE_PATH,
        markets: deployment.markets.map((m) => m.symbol),
        config: {
          maxPriceAgeSlots: Number(deployment.maxPriceAgeSlots),
          flightEnabled: false,
          flightFeeBps: 0,
          flightBuilderAuthority: null,
          flightBuilderTraderAccount: null,
          newPoliciesPaused: false,
        },
        lookupTable: deployment.lookupTable,
        collateral: deployment.collateral,
        onboardingApiUrl: deployment.onboardingApiUrl,
      },
      null,
      2,
    )}\n`,
  );
  log({
    event: "deployment",
    path: DEPLOYMENT_PATH,
    venue: "phoenix",
    lookupTable: deployment.lookupTable,
  });
  const live = new PhoenixLive(
    deployment.markets.map((m) => m.symbol),
    (event) => log({ ...event }),
  );
  let feed: PhoenixFeed | null = null;
  const mirror = PhoenixMirror.start(PHOENIX_DIR, validator.rpcUrl, (event) => {
    feed?.onMirrorEvent(event);
    if (event.event === "error" || event.event === "conditionalExecuted") log({ ...event });
  });
  feed = new PhoenixFeed(deployment, live, mirror);
  feed.start(Number(values.interval ?? 2000));

  const server = await startControlServer(
    {
      deployment,
      feed,
      fund: (wallet, amounts) => fund(rpc, deployment, admin, wallet, amounts, mintAuthority),
      book: (symbol) => feed?.book(symbol),
      onboarding,
    },
    controlPort,
  );
  log({ event: "ready", control: `http://127.0.0.1:${controlPort}`, rpc: validator.rpcUrl });

  const shutdown = () => {
    feed?.stop();
    server.close();
    validator.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function fundCommand(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { sol: { type: "string" }, usdc: { type: "string" } },
  });
  if (!positionals[0]) throw new Error("usage: fund <wallet>");
  const deployment = (await loadDeployment()) as Deployment | PhoenixDeployment;
  const rpc = createSolanaRpc(deployment.rpcUrl);
  const phoenix = deployment.venue === "phoenix";
  const admin = phoenix ? await loadKey(PHOENIX_DIR, "ramphub-admin") : await loadAdmin();
  const mintAuthority = phoenix ? await loadKey(PHOENIX_DIR, "payer") : admin;
  const result = await fund(
    rpc,
    deployment,
    admin,
    address(positionals[0]),
    {
      ...(values.sol ? { sol: Number(values.sol) } : {}),
      ...(values.usdc ? { usdc: Number(values.usdc) } : {}),
    },
    mintAuthority,
  );
  log({ event: "funded", ...result });
}

async function priceCommand(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { "control-port": { type: "string", default: "8788" } },
  });
  const [symbol, usd] = positionals;
  if (!symbol || !usd || !(Number(usd) > 0)) throw new Error("usage: price <SYMBOL> <usd>");
  // Through the running feed, so its next refresh keeps the new price.
  const response = await fetch(`http://127.0.0.1:${values["control-port"]}/price`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ symbol, usd: Number(usd) }),
  }).catch(() => {
    throw new Error("the local cluster is not running; start it with `up`");
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(result.error));
  log({ event: "price", ...result });
}

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, (argv: string[]) => Promise<void>> = {
  up,
  fund: fundCommand,
  price: priceCommand,
};
const run = command ? commands[command] : undefined;
if (!run) {
  process.stdout.write(USAGE);
  process.exit(command ? 2 : 0);
}
run(rest).catch((error: unknown) => {
  log({ event: "fatal", message: (error as Error).message });
  process.exit(1);
});
