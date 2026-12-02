#!/usr/bin/env node
// Has Phoenix changed its programs on mainnet?
//
// Reads each Phoenix program's deployed code (its program data account) from
// a mainnet RPC and compares a SHA-256 of it with config/phoenix-programs.json.
// Read-only. Exit code 1 when anything changed: re-run scripts/test-integration.sh
// against the new binaries before trusting the program with them (D-054).
//
//   node scripts/phoenix-programs.mjs            # compare
//   node scripts/phoenix-programs.mjs --record   # accept the current code
//
// PHOENIX_MAINNET_RPC_URL overrides the public RPC.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(root, "config", "phoenix-programs.json");
const rpc = process.env.PHOENIX_MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";

const PROGRAMS = {
  "phoenix-eternal": "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih",
  ember: "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy",
  hawkeye: "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj",
  flight: "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W",
  flicker: "FLickryJ5sBSyBRj7sSzMnsP93jvPxEqNKjvG49q9CEU",
};

async function call(method, params) {
  const response = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** SHA-256 and size of a program's deployed code, and the slot it was deployed in. */
async function fingerprint(programId) {
  const program = await call("getAccountInfo", [programId, { encoding: "base64" }]);
  if (!program?.value) throw new Error(`${programId} not found`);
  // Upgradeable loader: the program account holds its program data address.
  const data = Buffer.from(program.value.data[0], "base64");
  const programData = base58(data.subarray(4, 36));
  const account = await call("getAccountInfo", [programData, { encoding: "base64" }]);
  const bytes = Buffer.from(account.value.data[0], "base64");
  // Header: tag (4), deployment slot (8), optional upgrade authority (1 + 32).
  const slot = Number(bytes.readBigUInt64LE(4));
  const code = bytes.subarray(45);
  return {
    sha256: createHash("sha256").update(code).digest("hex"),
    bytes: code.length,
    deploySlot: slot,
  };
}

const current = {};
for (const [name, id] of Object.entries(PROGRAMS)) {
  current[name] = { id, ...(await fingerprint(id)) };
}

if (process.argv.includes("--record")) {
  writeFileSync(
    file,
    `${JSON.stringify({ recordedAt: new Date().toISOString(), programs: current }, null, 2)}\n`,
  );
  console.log(`recorded ${Object.keys(current).length} Phoenix programs in ${file}`);
  process.exit(0);
}

const recorded = JSON.parse(readFileSync(file, "utf8")).programs;
let changed = 0;
for (const [name, now] of Object.entries(current)) {
  const before = recorded[name];
  if (!before || before.sha256 !== now.sha256) {
    changed++;
    console.log(
      `CHANGED ${name}: deployed at slot ${now.deploySlot}, ${now.bytes} bytes` +
        (before ? ` (was ${before.bytes} bytes, slot ${before.deploySlot})` : " (not recorded)"),
    );
  } else {
    console.log(`same    ${name}`);
  }
}
if (changed > 0) {
  console.log(
    "\nPhoenix changed. Run scripts/test-integration.sh against the new binaries (delete .phoenix-bpf/ to refetch), fix what breaks, then record with --record.",
  );
  process.exit(1);
}
