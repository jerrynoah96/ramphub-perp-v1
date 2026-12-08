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
| 7   | Frontend: new trade, curve editor, what-if, position, close | done                          | v0.6-frontend        |
| 8   | Replay page                                                 | removed (D-067)               | v0.8-replay          |
| 9   | Usability acceptance tests and polish                       | done                          | v0.7-usability       |
| 10  | Threat model, fuzz and property tests, security checklist   | done                          | v0.9-security        |
| 11  | Devnet or mainnet smoke test                                | script ready (B-007)          | v0.10-smoke          |
| 12  | README, architecture, trust model, roadmap, demo script     | done                          | v0.11-readme         |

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

- M7: `apps/web` trading terminal (live Phoenix candles, stop/take-profit
  and zones on the chart, one-page ticket with presets and curve editor,
  positions/curve/what-if/order-book panel, depth within 1% and hourly
  funding in the ticker and market search), position view in the same
  terminal layout (key numbers bar, candle chart with zones and step
  markers, manage panel, steps and savings report tabs), positions page
  (summary, open/closed tabs, table on desktop and compact rows on phones),
  landing page (one-liner, leverage-by-price chart, three steps, playable
  fixture demo), first-run guided tour (curve, floor, worst case; skippable,
  remembered). The local stack also runs on a local Phoenix exchange:
  Phoenix's mainnet programs on solana-test-validator, mirrored every 2 s
  from Phoenix's live prices and order book (`crates/phoenix-localnet`,
  D-027). Indexer fix: it recovers when the RPC no longer knows a saved
  cursor, and one policy's failure no longer stops the rest.
- M9: Playwright usability suite (`apps/web/e2e`, 21 tests x desktop 1280 px
  and phone 375 px = 42 runs, all passing on the stub-venue local stack):
  open with a preset, tour, every ticket error and its one-click fix,
  customise a checkpoint or a zone, unsafe-zone fix, the full life of a
  trade driven by the crank, and axe WCAG 2.1 AA audits of every screen in
  both themes. Polish found by the suite: one-click fixes on amount, stop
  and take-profit errors, AA contrast fixes in both themes, a phone summary
  bar with the worst case on the trade page, header fitting 375 px.
- Program fix found on the local exchange (D-028): the native stop now
  executes up to 50% past its trigger, and a rebalance past the stop closes
  the position if the floor missed. Real-Phoenix integration suite: 12 tests.

## Usability self-review (M9)

Run: `LOCALNET_VENUE=stub scripts/dev-local.sh`, then in `apps/web`
`npx playwright test` (set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an installed
Chromium if Playwright's own browsers can't be downloaded).

| Acceptance criterion                                                                                             | Test                                      | Result                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A first-time user opens a protected trade with a preset in under 2 minutes and at most 6 clicks after connecting | `open-trade.spec.ts`                      | 4 clicks (skip tour, amount, Long, Open protected trade), about 8 s, desktop and 375 px. Defaults (Balanced, suggested stop, 5x) need no clicks.                                                                                                                                                                                                                       |
| Customise one checkpoint and see the effect in the preview within 3 interactions                                 | `customize.spec.ts`                       | 2 interactions to move a level (Customize, drag); 3 to change a zone's leverage (Customize, tap zone, minus). The level's description, the chart and the what-if update at once.                                                                                                                                                                                       |
| Every validation error says what is wrong and how to fix it, with a one-click fix where possible                 | `validation.spec.ts`, `customize.spec.ts` | Amount below the minimum or above the balance, stop on the wrong side or missing, take-profit on the wrong side or not a number, leverage too high for the stop, take-profit beyond safe reach, unsafe zone in the editor: each names the problem and offers a one-click fix. "Enter how much USDC to put in" is the only error without a button (nothing to suggest). |
| Closing takes at most 2 clicks plus wallet approval                                                              | `position.spec.ts`                        | Close, then Close and withdraw; the wallet's USDC rises by the amount the screen reports as returned (checked to within 5 cents).                                                                                                                                                                                                                                      |
| Worst case, current leverage and current zone visible without scrolling on desktop and mobile                    | `position.spec.ts`, `open-trade.spec.ts`  | Position view: all three in the top bar at 1280x800 and 375x740. Trade page: in the ticket on desktop; on phones a pinned summary bar shows the worst case.                                                                                                                                                                                                            |
| Responsive to 375 px, light and dark, keyboard accessible, WCAG AA                                               | `a11y.spec.ts`                            | axe WCAG 2.1 A/AA (contrast included) passes on the landing, trade, curve editor, open position and positions pages in both themes at both sizes. The tests drive the leverage slider from the keyboard; tabs, radio groups, checkpoint handles and the tour also take arrow keys.                                                                                     |

The crank-driven life of a trade (step down, step up, boost, pullback cap,
floor resized each time, close, money back, savings report) is covered by
`position.spec.ts`, which is the browser half of the Definition of Done.

- M8 (done, removed 2026-12-08 by D-067): `/replay` played real Phoenix
  candles (1h/4h, live or the saved copy in `public/replay/`) for a normal
  perp and Ramphub with pullback off and on, with playback, an
  opening-candle picker, the curve drawn on the price chart, an equity
  chart and end-of-run summaries (D-034). Linked from the header and the
  landing demo. Unit tests for the engine and the
  saved data; Playwright replay test and axe audit in both themes.
- The whole Playwright suite now passes on the local Phoenix exchange too
  (the position lifecycle: step down, up, pullback cap, floor resized each
  time, close and withdraw, savings report); the order book and funding
  panels were checked against live data.

- M10 (done): `THREAT_MODEL.md` (assets, actors, who enforces what, every
  threat with mitigation, residual risk and tests, security checklist);
  property tests on random instruction sequences (`tests/stub_properties.rs`,
  invariants after every operation, 300 cases pass); the remaining rebalance
  rules on the real binaries (real-Phoenix integration suite: 18 tests);
  compute measured per instruction (D-035, at most 330,445 units); D-010 and
  D-011 refreshed with live parameters.

- M11 (script ready): `ramphub-admin smoke` runs open, step down, step up,
  a refused no-op rebalance, close and tip withdrawal with at most 20 USD
  (D-036). Phoenix is not on devnet (checked; its beta runs on mainnet with
  test USDC), so it was rehearsed end to end on the local Phoenix exchange (15 USD in, 0.035 USD and 0.032 SOL spent). The mainnet
  run waits for the owner's approval in BLOCKERS.md B-007 (with B-005).
- Onboarding without Ellipsis Labs (D-037): Phoenix's public builder
  onboarding API is the default in the app and the smoke test, with the API's
  answer checked before the wallet signs; played locally by the control API.
  Smoke test and all 48 browser runs pass with it on the local exchange.
- CI (D-038): `.github/workflows/ci.yml` runs every check and suite except
  the browser one on each push, the real-Phoenix suite included, with the
  e2e suites required. Every step passes locally; GitHub does not start
  runs on the owner's personal private repositories yet (B-008).
- Real Phoenix for shorts and the other markets: `phoenix_markets.rs` runs a
  short's floor (stop above as a buy, take-profit below), step down, step up,
  native stop, past-stop close and pullback cap/release on SOL, and a full
  long and short life on BTC and ETH. The program's zone check rejected the
  first short curve (8.5x at a -10% take-profit would liquidate within the
  margin of the -2% level); the test curves use -5%.
- Deploy prepared (D-039): `scripts/deploy/deploy.sh` (verifiable build,
  reproducible; deploy; lookup table; upgrade authority to a Squads vault;
  the multisig creates the config via `ramphub-admin ... --authority`).
  Rehearsed end to end with a real Squads v4 multisig on a local validator
  with mainnet's features; the deployer ends with no power. Found: SIMD-0500
  (pending on mainnet) will stop SBPF v0 deploys. `set-program-id.sh` fixed
  for macOS.
- Operations (D-040): container images for the crank and indexer, a compose
  file and `deploy/OPERATIONS.md` (monitoring signals, incident playbooks).
  Built and run against the local Phoenix exchange.
- Phoenix beta build (D-041): the `phoenix-beta` feature, `PHOENIX_ENV` in
  the SDK and tools, exchange keys read from the chain, and every beta
  address checked against Rise and on mainnet (read-only; Hawkeye's view
  simulated). This found and fixed a wrong mainnet USDC mint in the SDK. A
  beta smoke test still needs Ellipsis Labs (test USDC, onboarding).
- Web hosting (D-042): security headers (CSP built from the configured
  endpoints, no framing, HSTS), `apps/web/.env.example`, hosting steps in
  `deploy/OPERATIONS.md`; `e2e/security.spec.ts` added. 52 browser runs pass
  with the policy, and it also holds on a production build. Fixed a crash in
  the local cluster's Phoenix WebSocket client (recursion on error).
- Audit package: `AUDIT.md` (scope, instructions, invariants mapped to code
  and tests, review priorities, accepted risks, reproducible build).
- Leverage changes only at the owner's marks (D-051, the owner's decision on
  2026-10-07): no band resizes; a trade without marks is a normal trade;
  every resize is capped so it survives to its zone's next boundary. New
  marks-only vectors for scenarios A to F (hand-checked), property tests,
  and tests on both venues; the brief's band-model fixtures still pass in
  curve-math.
- UX pass (2026-11-02): the ticket shows liquidation, size in coins, funding
  and an adjustable slippage (to the 3% limit) and the preset's actual steps;
  the position shows what a normal perp would hold, the next mark each way,
  liquidation, funding and the step fees left; a share card; clearer chart
  labels with the stop in view; a ticker that fits; a phone layout that opens
  on the ticket; a recording mode (`?demo`, `NEXT_PUBLIC_DEMO=1`).
- Limit entries (D-052) and partial closes (D-053): program, SDK, crank and
  app, tested on the simulated venue, in the property test, on Phoenix's
  binaries and in the browser.
- Phoenix's 2026 mainnet upgrade (D-054, 2026-11-03): Rise 0.9.0; the
  program now sets the isolated child's `disable_collateral_sweep` itself
  (Phoenix copies the parent's preferences onto the child); every suite
  passes on the new binaries; `scripts/phoenix-programs.mjs` and a daily
  workflow flag the next change to Phoenix's programs.
- Public devnet demo (D-058, 2026-11-11): the program with the simulated
  venue under its own id (`--features devnet-demo`,
  `4P8KChwCuzxBiS39RGLYQNtZd3eAGZ4d3Bhp46EqdsrV`) on devnet, deployed by
  `deploy/devnet/setup.sh`; the control API (`serve --public`: prices that
  follow Phoenix, a faucet of 1,000 test USDC (SOL from Solana's faucet, D-065), price moves held
  within 1.5x of Phoenix and released after 10 minutes), the crank and the
  app (`NEXT_PUBLIC_CLUSTER=devnet`) on Railway, in a project of their own
  (`deploy/devnet/README.md`). Checked on the hosted site: a trade opened
  from the browser, stepped down and back up by the crank with the floor
  resized. Fixed on the way: the control API retries the public RPC's 429s,
  the history reader no longer loses a step an RPC lists before it serves
  it (the indexer kept its cursor past it), and the position page reads
  each transaction once.
- Deposits from other chains (D-057, 2026-11-09): "Add funds" takes USDC,
  USDT or the main coin on nine chains and delivers USDC on Solana to the
  user's wallet through Aurora Intents; estimate while typing, deposit
  address with its network and amount, live status. Verified against
  Aurora's live API; browser test with a stand-in for Aurora.
- Describe it (D-056, 2026-11-08): type how leverage should move ("halve my
  leverage every 3% it falls, add 1x every 4% up, max 10x") and get the
  curve, read back in plain words; the curve editor stays for advanced
  traders. Parser unit tests (both sides, repeats, caps, pullback, stop and
  take-profit, what it leaves out) and browser tests that open a trade with
  a described curve.
- Plainer trade flow (D-066, 2026-12-08): the ticket lists the plan in words
  with a "what you keep vs a normal trade" box, an Off choice, visible style
  summaries and one name per thing (stop-loss, automation fees); the tour is
  one worked example.
- The simulated market shows Phoenix's live order book and depth, marked
  as a reference (D-068, 2026-12-08).
- Test controls panel removed; test USDC and the devnet SOL faucet link are
  in the Add funds dialog (D-069, 2026-12-08).
- Curve editor tour (2026-11-07): the trade page's tour gains a fourth step
  pointing at Customize, and the curve editor has its own five-step tour the
  first time it opens (reading the curve, moving a level, a zone's leverage,
  adding a level, the plain-words summary), replayable from "How this
  works". On phones the card never covers its target's title or itself.
- Google sign-in (D-055, 2026-11-07): "Continue with Google" through Privy
  creates a Solana wallet for users without one; browser wallets still
  connect the same way. "Add funds" and "Export wallet key" in the account
  menu. Google is enabled in the owner's Privy app (B-009).
- Internal security review (`REVIEW.md`): 2 high, 4 medium and 8 low
  findings plus hardening items, each reproduced or checked on Phoenix's
  binaries. All fixed with regression tests (D-043 to D-050), except L-6,
  mitigated with a 3% slippage cap, and L-8, documented (an optional
  onboarding path). Hardening items 1, 3 and 9 fixed; the rest documented.

- M12 (done): README.md with the curve rules and fixture tables, an
  architecture diagram, the trust model, setup, the local Phoenix stack,
  testing, a 3-minute demo script, what is left before mainnet and the
  roadmap.

## Definition of Done

| Item                                                                                                                                                                            | Status                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Curve-math fixtures pass in Rust and TypeScript from shared vectors                                                                                                             | Done (`test-vectors/curve-math*.json`)                                                                                                                                 |
| Program unit, integration, property and fuzz tests pass against the real Phoenix programs on the local harness                                                                  | Done: 18 integration (longs on SOL), 9 for shorts and BTC/ETH, 5 Flight, 5 probe tests on the live binaries; property tests on curve math and on instruction sequences |
| In the browser: create with a preset or custom curve, step down, step up and pullback cap by the crank, floor resized each time, close with all collateral back, savings report | Done on the local Phoenix exchange (`e2e/position.spec.ts`, desktop and 375 px)                                                                                        |
| All usability acceptance tests pass                                                                                                                                             | Done (self-review above; suite passes on the local Phoenix exchange)                                                                                                   |
| Mainnet smoke-test script ready, run with approval or listed in BLOCKERS.md                                                                                                     | Ready, listed as B-007 (rehearsed locally)                                                                                                                             |
| No instruction lets anyone but the owner withdraw; THREAT_MODEL.md documents every trust assumption                                                                             | Done                                                                                                                                                                   |
| Frequent, well-described commits, all by jerrynoah96, no attribution trailers                                                                                                   | Done (checked before every push)                                                                                                                                       |
| PROGRESS.md complete; BLOCKERS.md lists what needs the owner; DECISIONS.md explains the tradeoffs                                                                               | Done (D-001 to D-058)                                                                                                                                                  |

## Next

- The owner's items in BLOCKERS.md: B-005 (deploy keypair, upgrade
  authority) and B-007 (the mainnet smoke test, with approval); optionally
  B-003 and B-006; B-008 so CI can run on GitHub; the real site's domain
  in Privy's allowed domains before launch (B-009).

## Known issues

- Integration tests and the local Phoenix exchange need network access to a
  Solana mainnet RPC (program dumps, cached 24 h in `.phoenix-bpf/`) and to
  perp-api.phoenix.trade (live data).
- A price gap of more than 50% through the stop still leaves the native
  floor unfilled until a rebalance or the owner closes (D-028, THREAT_MODEL.md).
- The program is upgradeable: the upgrade authority should be a multisig
  with a timelock, or the program made immutable, before real funds
  (THREAT_MODEL.md).
