#!/usr/bin/env node
/**
 * `ramphub-crank`: watches every active policy and sends `rebalance` when
 * the curve calls for a resize (collecting the tip) or a state update is
 * worth recording. Anyone can run it; see `--help`.
 */

import { PHOENIX_GLOBAL_CONFIG, verifyExchangeKeys } from "@ramphub-perp/sdk";

import { ConfigError, USAGE, loadExchangeKeys, loadKeypair, parseConfig } from "./config.js";
import { Crank } from "./crank.js";
import { PhoenixMarketSource, StubMarketSource, type MarketSource } from "./markets.js";
import { RpcChain } from "./rpcChain.js";
import { jsonLog, runLoop } from "./runner.js";
import { PhoenixVenueBuilder, StubVenueBuilder, type VenueBuilder } from "./venues.js";

/** Warn when the fee payer drops below this many lamports. */
const LOW_BALANCE_LAMPORTS = 10_000_000n;

async function main(): Promise<number> {
  let config;
  try {
    config = parseConfig(process.argv.slice(2), process.env);
  } catch (error) {
    if (!(error instanceof ConfigError) && !(error instanceof TypeError)) throw error;
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (config === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  const signer = await loadKeypair(config.keypairPath);
  const chain = new RpcChain({
    rpcUrl: config.rpcUrl,
    signer,
    lookupTables: config.lookupTables,
    programId: config.programId,
  });

  let venue: VenueBuilder;
  let markets: MarketSource;
  if (config.venue === "phoenix") {
    const exchange = await loadExchangeKeys(config.exchangeSource);
    const globalConfig = await chain.account(PHOENIX_GLOBAL_CONFIG);
    if (!globalConfig)
      throw new ConfigError("Phoenix global configuration not found on this cluster");
    verifyExchangeKeys(exchange, globalConfig.data);
    venue = new PhoenixVenueBuilder(chain, exchange);
    markets = new PhoenixMarketSource(chain, exchange.perpAssetMap);
  } else {
    venue = new StubVenueBuilder(chain, config.programId);
    markets = new StubMarketSource(chain);
  }

  const crank = new Crank(chain, {
    programId: config.programId,
    venue,
    markets,
    planner: config.planner,
    priorityFeeMicroLamports: config.priorityFeeMicroLamports,
    dryRun: config.dryRun,
    log: jsonLog,
  });

  jsonLog({
    event: "start",
    payer: signer.address,
    venue: config.venue,
    programId: config.programId,
    dryRun: config.dryRun,
  });

  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      jsonLog({ event: "stopping", signal: sig });
      stop.abort();
    });
  }

  let passes = 0;
  const failures = await runLoop(
    async () => {
      if (passes++ % 100 === 0) {
        const payer = await chain.account(signer.address);
        const balance = payer?.lamports ?? 0n;
        if (balance < LOW_BALANCE_LAMPORTS) {
          jsonLog({ event: "low_balance", payer: signer.address, lamports: balance });
        }
      }
      const report = await crank.tick();
      for (const skip of report.skipped) {
        if (skip.reason !== "nothing") jsonLog({ event: "skipped", ...skip });
      }
    },
    { intervalMs: config.intervalMs, once: config.once, signal: stop.signal, log: jsonLog },
  );
  return config.once && failures > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    jsonLog({ event: "fatal", message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  },
);
