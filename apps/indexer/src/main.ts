#!/usr/bin/env node
/**
 * ramphub-indexer: keeps a SQLite copy of every policy and its steps and
 * serves it over HTTP. Read-only: it holds no keys and sends nothing.
 */

import { parseArgs } from "node:util";

import { address, createSolanaRpc } from "@solana/kit";
import { PROGRAM_ID } from "@ramphub-perp/sdk";

import { startApi } from "./api.js";
import { Store } from "./db.js";
import { Indexer } from "./indexer.js";

const USAGE = `ramphub-indexer [options] (environment variable in brackets)

  --rpc <url>            Solana JSON-RPC endpoint [RAMPHUB_RPC_URL]
  --program-id <addr>    program to index (default ${PROGRAM_ID}) [RAMPHUB_PROGRAM_ID]
  --db <path>            SQLite file (default indexer.sqlite) [RAMPHUB_INDEXER_DB]
  --port <n>             HTTP port (default 8787) [RAMPHUB_INDEXER_PORT]
  --host <ip>            HTTP bind address (default 127.0.0.1) [RAMPHUB_INDEXER_HOST]
  --interval <ms>        pause between syncs (default 3000) [RAMPHUB_INDEXER_INTERVAL_MS]
`;

const log = (entry: Record<string, unknown>) =>
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), ...entry }, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    )}\n`,
  );

async function main() {
  const { values } = parseArgs({
    options: {
      rpc: { type: "string" },
      "program-id": { type: "string" },
      db: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      interval: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const env = process.env;
  const rpcUrl = values.rpc ?? env.RAMPHUB_RPC_URL;
  if (!rpcUrl) {
    process.stderr.write(`set --rpc or RAMPHUB_RPC_URL\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const programText = values["program-id"] ?? env.RAMPHUB_PROGRAM_ID;
  const programId = programText ? address(programText) : PROGRAM_ID;
  const store = new Store(values.db ?? env.RAMPHUB_INDEXER_DB ?? "indexer.sqlite");
  const indexer = new Indexer(createSolanaRpc(rpcUrl), store, programId);
  const port = Number(values.port ?? env.RAMPHUB_INDEXER_PORT ?? 8787);
  const host = values.host ?? env.RAMPHUB_INDEXER_HOST ?? "127.0.0.1";
  const interval = Number(values.interval ?? env.RAMPHUB_INDEXER_INTERVAL_MS ?? 3000);
  const server = await startApi(store, port, host);
  log({ event: "start", rpcUrl, programId, api: `http://${host}:${port}` });

  let stopped = false;
  const stop = () => {
    stopped = true;
    server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let failures = 0;
  while (!stopped) {
    try {
      const report = await indexer.sync();
      const { failed, ...summary } = report;
      if (summary.newSteps > 0) log({ event: "sync", ...summary });
      for (const f of failed) log({ event: "sync_policy_error", ...f });
      failures = 0;
    } catch (error) {
      failures++;
      log({ event: "sync_error", failures, message: (error as Error).message });
    }
    await new Promise((resolve) => setTimeout(resolve, interval * 2 ** Math.min(failures, 5)));
  }
  store.close();
}

main().catch((error: unknown) => {
  log({ event: "fatal", message: (error as Error).message });
  process.exitCode = 1;
});
