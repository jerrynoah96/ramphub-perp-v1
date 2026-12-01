# Progress

## Milestones

| #   | Milestone                                                   | Status                        | Tag                  |
| --- | ----------------------------------------------------------- | ----------------------------- | -------------------- |
| 0   | Repository bootstrap (identity, attribution, hooks, docs)   | done                          |                      |
| 1   | Research and spike                                          | done                          |                      |
| 2   | `curve-math` (Rust + TypeScript) with shared vectors        | done                          | v0.1-curve-math      |
| 3   | Program accounts and instructions, Phoenix CPI stubbed      | done                          | v0.2-program-stubbed |
| 4   | Phoenix CPI integration on the local harness                | done; passes on live binaries | v0.3-phoenix-cpi     |
| 5   | Flight Code integration and fee config                      | done; passes on live binaries | v0.4-flight          |
| 6   | Crank bot and indexer                                       | done                          | v0.5-crank-indexer   |
| 7   | Frontend: new trade, curve editor, what-if, position, close | in progress                   |                      |
| 8   | Replay page                                                 | not started                   |                      |
| 9   | Usability acceptance tests and polish                       | not started                   |                      |
| 10  | Threat model, fuzz and property tests, security checklist   | not started                   |                      |
| 11  | Devnet or mainnet smoke test                                | not started                   |                      |
| 12  | README, architecture, trust model, roadmap, demo script     | not started                   |                      |

## Done

- M0: repository-local git identity (`jerrynoah96`), pre-commit gate
  (key/env file block, gitleaks,
  rustfmt, clippy, prettier, eslint), tracking documents.
- M1: read the Rise docs and the three on-chain CPI examples; installed the SBF
  toolchain (Agave 4.2.2, platform-tools v1.54) and built the Rise
  `example-program`; chose Pinocchio (D-001); designed the program-owned
  trader (D-006), onboarding paths (D-007), price source (D-008), equity
  reads (D-009) and the liquidation model (D-010). Executing the examples and
  the PDA-trader spike against real Phoenix programs needs the protocol BPFs,
  which cannot be downloaded from this environment (B-001); the spike steps
  (register, deposit, market order, reduce-only partial close, stop order) are
  written as integration tests in M4 so they run as soon as B-001 is resolved.
- M2: `crates/curve-math` (no_std Rust) and `packages/curve-math-ts` with the
  shared vectors in `test-vectors/`. All brief fixtures (A to G, band, safety)
  and fee-enabled variants pass in both languages; 250 random differential
  cases agree bit for bit; Rust property tests cover the core invariants.

- M3: Pinocchio program (`programs/ramphub-perp`): config, `create_policy`,
  permissionless `rebalance`, `update_curve`, `close_policy`, tips, self-CPI
  step events, venue abstraction with a simulated exchange (`stub-venue`).
  33 LiteSVM tests including fixture scenarios A to E matched exactly against a
  curve-math replica. Run with `scripts/test-program.sh`.

- M4: real Phoenix venue (`venue/phoenix.rs`): PDA trader attach, isolated
  child registration and sync, Ember + Phoenix deposit, market orders,
  100% position conditional order as the native floor (D-016), Hawkeye equity,
  sweep/withdraw/Ember back to the owner, re-runnable close for queued
  withdrawals (D-017), strict account validation (D-018). Unit tests check the
  in-place account readers against the Rise views on a mainnet perp asset map
  snapshot. Eight integration tests (`tests/phoenix_integration.rs`: open with
  native floor, onboarding required, step down with reduce-only, step up,
  conditional-slot reuse, close, native stop without crank, spoofed accounts)
  compile and skip here; they run with `scripts/test-integration.sh` once
  B-001 is resolved.

- M5: Flight routing of market orders with the admin fee as an override
  (capped at 10 bps, required except on close), validated against the config
  (D-019); program-driven onboarding of the PDA parent, delegated or through
  Flight (D-007). Unit tests check the Flight and market order encodings byte
  for byte against the Rise builders; three more integration tests
  (`tests/phoenix_flight.rs`: builder fee, account substitution, delegated
  onboarding) skip here until B-001.

- M6 (in progress): `packages/sdk` TypeScript client (instruction builders,
  account/event decoders, PDAs, Phoenix venue tail, Phoenix account readers,
  rebalance preview) checked against `test-vectors/program-codec.json`, which
  the program's tests generate; `apps/crank` core (planner, market sources,
  venue builders, tick with simulate-then-send) with end-to-end tests against
  the stub-venue program binary in LiteSVM.

- M4/M5 on the live binaries (2026-10-02, owner's machine): the probes,
  integration and Flight suites now run against the mainnet Phoenix, Ember,
  Hawkeye and Flight programs and pass (5 + 10 + 4 tests). Running them
  found and fixed four problems: the Rise CPI wrapper for the floor order
  drops an account (D-021); Phoenix rejects withdrawals within its deposit
  cooldown, which reverted early closes (D-017); Flight's fee transfer is
  refused within the cooldown (D-020); delegated onboarding fails on an
  ungated exchange (D-022). The harness now gates the fixture like mainnet.
- M6 (done): crank JSON-RPC chain, CLI with JSON logs and backoff,
  planner/config/loop unit tests and a JSON-RPC end-to-end test against a
  local validator; `apps/localnet` (stub-venue cluster, mock USDC, markets,
  price feed acting as the native-floor executor, control API);
  `apps/admin` (config, Flight onboarder, lookup tables; simulate by
  default); `apps/indexer` (SQLite, read-only HTTP API, end-to-end tested);
  SDK direct-chain history reads for the frontend fallback.

- M7 (in progress): `apps/web` trading terminal (live Phoenix candles,
  stop/take-profit and zones on the chart, one-page ticket with presets and
  curve editor, positions/curve/what-if panel), position view, close flow
  and savings report; open-trade Playwright test (4 clicks, desktop and
  375 px). The local stack now runs on a local Phoenix exchange: Phoenix's
  mainnet programs on solana-test-validator, mirrored every 2 s from
  Phoenix's live prices and order book (`crates/phoenix-localnet`, D-027).
  Verified end to end: open from the browser, step down, step up, native
  floor on a 3% gap through the stop.
- Program fix found on the local exchange (D-028): the native stop now
  executes up to 50% past its trigger, and a rebalance past the stop closes
  the position if the floor missed. Real-Phoenix integration suite: 12 tests.

## Next

- M7 rest: restyle the positions pages to match the terminal, landing page,
  first-run tour, order-book panel and live funding in the ticker.

## Known issues

- Integration tests and the local Phoenix exchange need network access to a
  Solana mainnet RPC (program dumps, cached 24 h in `.phoenix-bpf/`) and to
  perp-api.phoenix.trade (live data).
- A price gap of more than 50% through the stop still leaves the native
  floor unfilled until a rebalance or the owner closes (D-028; THREAT_MODEL
  entry pending in M10).
- Live Phoenix parameters differ from the values recorded in D-010/D-011
  (taker fee 3.5 bps, SOL and ETH 25x, BTC 40x): fee-enabled vectors and the
  docs are refreshed in M10.
